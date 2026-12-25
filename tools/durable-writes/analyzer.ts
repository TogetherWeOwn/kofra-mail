import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

export type Subsystem = 'mailbox' | 'sweeper' | 'outbox' | 'link-storage';
export type StoreKind =
  | 'do_sql'
  | 'do_kv'
  | 'do_sync_kv'
  | 'do_alarm'
  | 'r2'
  | 'd1'
  | 's3'
  | 'queue'
  | 'sweeper_rpc'
  | 'quota_rpc'
  | 'mailbox_rpc'
  | 'email'
  | 'alerts';

export type WriteSite = {
  file: string;
  line: number;
  symbol: string;
  store: StoreKind;
  operation: string;
  atomicRegion: string | null;
  awaited: boolean;
};

export type FunctionWriteSummary = {
  id: string;
  file: string;
  line: number;
  symbol: string;
  isAsync: boolean;
  stores: StoreKind[];
  writes: WriteSite[];
  multiStep: boolean;
  reasons: string[];
  hasBannedPostCommitRelease: boolean;
};

export type AnalysisResult = {
  functions: FunctionWriteSummary[];
  allWrites: WriteSite[];
  restorePortsHasRelease: boolean;
};

const TARGET_DIRS = [
  'workers/mail-backend/src',
  'workers/mail-send/src',
  'packages/link-storage/src',
] as const;

const MUTATING_SQL = /\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP)\b/i;
const STARTS_WITH_WRITE = /^\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP)\b/i;
const DO_KV_METHODS = new Set(['put', 'delete', 'deleteAll']);
const DO_ALARM_METHODS = new Set(['setAlarm', 'deleteAlarm']);
const DO_SYNC_KV_METHODS = new Set(['put', 'delete']);
// `resumeMultipartUpload` only returns a handle. The calls on that handle are the writes.
const R2_WRITE_METHODS = new Set(['put', 'delete', 'createMultipartUpload']);
const R2_MULTIPART_METHODS = new Set(['uploadPart', 'complete', 'abort']);
const QUEUE_WRITE_METHODS = new Set(['send', 'sendBatch']);
const SWEEPER_WRITE_METHODS = new Set([
  'register',
  'hold',
  'holdProvisional',
  'confirm',
  'release',
  'releaseTombstoned',
  'registerSend',
  'releaseSend',
  'rearm',
]);
const QUOTA_WRITE_METHODS = new Set(['reserve', 'confirm', 'release']);
const S3_OBJECT_WRITE_METHODS = new Set([
  'put',
  'putUpload',
  'putStream',
  'deleteGeneration',
  'create',
  'part',
  'complete',
  'abort',
  'delete',
]);
const MAILBOX_RPC_WRITE_METHODS = new Set([
  'deliver',
  'restoreFromBackup',
  'operatorRevokeLink',
  'linkObjectDisposition',
  'chargeFileLink',
  'claimSend',
  'markSend',
  'authorizeDispatch',
  'recordResult',
  'delaySend',
  'abandonClaim',
  'recordStoredResults',
  'recordSendEvent',
]);
const ATOMIC_WRAPPER_NAMES = new Set(['transactionSync', 'transaction']);
// The only stores a Durable Object transaction can roll back.
const TRANSACTION_STORES = new Set<StoreKind>(['do_sql', 'do_kv', 'do_sync_kv', 'do_alarm']);
const INLINE_CALLBACK_WRAPPERS = new Set([
  'transactionSync',
  'transaction',
  'run',
  'rearm',
  'local',
  'exclusive',
  'commit',
  'mutate',
  'changeMany',
  'save',
  'withKey',
  'workLane',
  'map',
  'forEach',
  'flatMap',
  'filter',
  'some',
  'every',
  'reference',
  'batch',
  'then',
  'catch',
  'finally',
]);

const ASYNC_STORES = new Set<StoreKind>([
  'd1',
  'r2',
  's3',
  'queue',
  'do_kv',
  'do_alarm',
  'sweeper_rpc',
  'quota_rpc',
  'mailbox_rpc',
  'email',
  'alerts',
]);

function relPosix(root: string, fileName: string): string {
  return path.relative(root, fileName).split(path.sep).join('/');
}

function isTargetFile(rel: string): boolean {
  if (!rel.endsWith('.ts') || rel.endsWith('.d.ts')) return false;
  return TARGET_DIRS.some((dir) => rel.startsWith(`${dir}/`));
}

function loadProgram(root: string, extraFiles: Record<string, string> = {}): ts.Program {
  const configPath = path.join(root, 'workers/mail-backend/tsconfig.json');
  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  if (read.error) {
    throw new Error(`Failed to read tsconfig: ${ts.flattenDiagnosticMessageText(read.error.messageText, '\n')}`);
  }
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(configPath));
  const files = new Set<string>();
  for (const dir of TARGET_DIRS) {
    const absDir = path.join(root, dir);
    if (!fs.existsSync(absDir)) continue;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
        files.add(path.join(absDir, entry.name));
      }
    }
  }
  const virtualMap = new Map<string, string>();
  for (const [rel, content] of Object.entries(extraFiles)) {
    const abs = path.resolve(root, rel);
    virtualMap.set(abs, content);
    files.add(abs);
  }
  const host = ts.createCompilerHost(parsed.options, true);
  const origGetSourceFile = host.getSourceFile.bind(host);
  const origFileExists = host.fileExists.bind(host);
  const origReadFile = host.readFile.bind(host);
  host.fileExists = (fileName) => virtualMap.has(path.resolve(fileName)) || origFileExists(fileName);
  host.readFile = (fileName) => virtualMap.get(path.resolve(fileName)) ?? origReadFile(fileName);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
    const virtual = virtualMap.get(path.resolve(fileName));
    if (virtual !== undefined) {
      return ts.createSourceFile(fileName, virtual, languageVersion, true);
    }
    return origGetSourceFile(fileName, languageVersion, onError, shouldCreate);
  };
  return ts.createProgram([...files], { ...parsed.options, noEmit: true }, host);
}

function collectModuleConsts(sf: ts.SourceFile): Map<string, ts.Expression> {
  const map = new Map<string, ts.Expression>();
  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          map.set(decl.name.text, decl.initializer);
        }
      }
    }
  }
  return map;
}

function collectScopeConsts(fnNode: ts.Node, moduleConsts: Map<string, ts.Expression>): Map<string, ts.Expression> {
  const map = new Map<string, ts.Expression>(moduleConsts);
  function visit(node: ts.Node) {
    if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          map.set(decl.name.text, decl.initializer);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(fnNode);
  return map;
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isNonNullExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function findObjectPropertyInit(
  objExpr: ts.Expression,
  propName: string,
  consts: Map<string, ts.Expression>,
  seen: Set<string>,
): ts.Expression | null {
  const unwrapped = unwrapExpression(objExpr);
  if (ts.isObjectLiteralExpression(unwrapped)) {
    for (const prop of unwrapped.properties) {
      if (ts.isPropertyAssignment(prop)) {
        const key = prop.name.getText().replace(/^['"]|['"]$/g, '');
        if (key === propName) return prop.initializer;
      } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === propName) {
        return prop.name;
      }
    }
    return null;
  }
  if (ts.isIdentifier(unwrapped)) {
    const guard = `obj:${unwrapped.text}`;
    if (seen.has(guard)) return null;
    const init = consts.get(unwrapped.text);
    if (!init) return null;
    const next = new Set(seen);
    next.add(guard);
    return findObjectPropertyInit(init, propName, consts, next);
  }
  if (ts.isPropertyAccessExpression(unwrapped)) {
    const parentInit = findObjectPropertyInit(unwrapped.expression, unwrapped.name.text, consts, seen);
    if (parentInit) return findObjectPropertyInit(parentInit, propName, consts, seen);
  }
  return null;
}

/** SQL text the callers pass to each parameter. `open` means at least one caller passes text we cannot read. */
type ParamStringMap = Map<ts.ParameterDeclaration, { values: string[]; open: boolean }>;

/** Stands for a part of the text that we cannot read. */
const UNREADABLE = ' ? ';

/** `value: null` is an assignment that we cannot read, such as destructuring. `appends` is `+=`. */
type Reassignment = { value: ts.Expression | null; appends: boolean };
const reassignments = new WeakMap<ts.Declaration, Reassignment[]>();

/** What a `let`, `var` or parameter is set to after its declaration. */
function reassignedValues(decl: ts.ParameterDeclaration | ts.VariableDeclaration, id: ts.Identifier, checker: ts.TypeChecker): Reassignment[] {
  const cached = reassignments.get(decl);
  if (cached) return cached;
  const found: Reassignment[] = [];
  const isTarget = (n: ts.Node): boolean =>
    ts.isIdentifier(n) && n.text === id.text && checker.getSymbolAtLocation(n)?.valueDeclaration === decl;
  // The `[query]` or `{ sql: query }` side of a destructuring assignment. A property key alone is not a target.
  const destructures = (n: ts.Node): boolean => {
    const target = ts.isExpression(n) ? unwrapExpression(n) : n;
    if (ts.isArrayLiteralExpression(target)) return target.elements.some(destructures);
    if (ts.isObjectLiteralExpression(target)) return target.properties.some(destructures);
    if (ts.isPropertyAssignment(target)) return destructures(target.initializer);
    if (ts.isShorthandPropertyAssignment(target)) {
      return target.name.text === id.text && checker.getShorthandAssignmentValueSymbol(target)?.valueDeclaration === decl;
    }
    if (ts.isSpreadElement(target) || ts.isSpreadAssignment(target)) return destructures(target.expression);
    if (ts.isBinaryExpression(target) && target.operatorToken.kind === ts.SyntaxKind.EqualsToken) return destructures(target.left);
    return isTarget(target);
  };
  const visit = (n: ts.Node): void => {
    if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      if (isTarget(unwrapExpression(n.left))) found.push({ value: n.right, appends: n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken });
      else if (destructures(n.left)) found.push({ value: null, appends: false });
    } else if ((ts.isForOfStatement(n) || ts.isForInStatement(n)) && destructures(n.initializer)) {
      found.push({ value: null, appends: false });
    }
    ts.forEachChild(n, visit);
  };
  visit(decl.getSourceFile());
  reassignments.set(decl, found);
  return found;
}

function passedText(passed: { values: string[]; open: boolean } | undefined): string | null {
  return passed ? pickSqlText(passed.open ? [...passed.values, null] : passed.values) : null;
}

/** The one text that stands for several possible ones: a write if any is one, unreadable if any is, else a read. */
function pickSqlText(texts: Array<string | null>): string | null {
  return texts.find(isMutatingSqlText) ?? (texts.some(isUnreadableSqlText) ? null : (texts[0] ?? null));
}

function resolveStaticString(
  expr: ts.Expression,
  consts: Map<string, ts.Expression>,
  checker?: ts.TypeChecker,
  seen = new Set<string>(),
  paramStrings?: ParamStringMap,
): string | null {
  const unwrapped = unwrapExpression(expr);
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) return unwrapped.text;
  if (ts.isTemplateExpression(unwrapped)) {
    let out = unwrapped.head.text;
    for (const span of unwrapped.templateSpans) {
      const resolved = resolveStaticString(span.expression, consts, checker, seen, paramStrings);
      out += resolved ?? UNREADABLE;
      out += span.literal.text;
    }
    return out;
  }
  if (ts.isBinaryExpression(unwrapped) && unwrapped.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = resolveStaticString(unwrapped.left, consts, checker, seen, paramStrings);
    const right = resolveStaticString(unwrapped.right, consts, checker, seen, paramStrings);
    if (left !== null || right !== null) return `${left ?? UNREADABLE}${right ?? UNREADABLE}`;
    return null;
  }
  if (ts.isConditionalExpression(unwrapped)) {
    return pickSqlText([unwrapped.whenTrue, unwrapped.whenFalse].map((e) => resolveStaticString(e, consts, checker, seen, paramStrings)));
  }
  if (ts.isIdentifier(unwrapped)) {
    const variable = checker?.getSymbolAtLocation(unwrapped)?.valueDeclaration;
    // Stands for the earlier text of a variable inside its own new value: `query = query + ' LIMIT 1'`.
    const earlier = `\0${variable?.getStart()}\0`;
    if (seen.has(earlier)) return earlier;
    if (seen.has(unwrapped.text)) return null;
    const init = consts.get(unwrapped.text);
    if (checker && variable && (ts.isParameter(variable) || (ts.isVariableDeclaration(variable) && !(variable.parent.flags & ts.NodeFlags.Const)))) {
      const assigned = reassignedValues(variable, unwrapped, checker);
      if (assigned.length > 0) {
        const next = new Set(seen);
        next.add(unwrapped.text);
        const read = (e: ts.Expression | null | undefined, scope: Set<string>) => (e ? resolveStaticString(e, consts, checker, scope, paramStrings) : null);
        const starts = [ts.isParameter(variable) ? passedText(paramStrings?.get(variable)) : read(variable.initializer, next)];
        const wraps: string[] = [];
        const appended: string[] = [];
        const self = new Set(next).add(earlier);
        for (const { value, appends } of assigned) {
          const text = read(value, self);
          if (appends) appended.push((text ?? UNREADABLE).replaceAll(earlier, ''));
          else if (text?.startsWith(earlier)) appended.push(text.slice(earlier.length).replaceAll(earlier, ''));
          else if (text?.includes(earlier)) wraps.push(text);
          else starts.push(text);
        }
        const start = pickSqlText(starts) ?? UNREADABLE;
        const texts = [...starts, ...wraps.map((text) => text.replaceAll(earlier, () => start))].map((text) => (text ?? UNREADABLE) + appended.join(''));
        // An empty text gets its verb from any one of the parts that are added to it.
        const verbs = starts.some((text) => text?.trim() === '') ? appended.filter((text) => STARTS_WITH_WRITE.test(text)) : [];
        return pickSqlText([...texts, ...verbs]);
      }
    }
    if (init) {
      const next = new Set(seen);
      next.add(unwrapped.text);
      const resolved = resolveStaticString(init, consts, checker, next, paramStrings);
      if (resolved !== null) return resolved;
    }
    if (checker) {
      const t = checker.getTypeAtLocation(unwrapped);
      if (t.isStringLiteral()) return t.value;
      if (paramStrings) {
        const sym = checker.getSymbolAtLocation(unwrapped);
        const decl = sym?.valueDeclaration;
        if (decl && ts.isParameter(decl)) {
          const passed = paramStrings.get(decl);
          if (passed) return passedText(passed);
        }
      }
    }
    return null;
  }
  if (ts.isPropertyAccessExpression(unwrapped)) {
    if (checker) {
      const t = checker.getTypeAtLocation(unwrapped);
      if (t.isStringLiteral()) return t.value;
      const sym = checker.getSymbolAtLocation(unwrapped);
      const decl = sym?.valueDeclaration;
      if (decl && (ts.isPropertyAssignment(decl) || ts.isPropertyDeclaration(decl)) && decl.initializer) {
        const guard = `decl:${decl.getStart()}`;
        if (!seen.has(guard)) {
          const next = new Set(seen);
          next.add(guard);
          const resolved = resolveStaticString(decl.initializer, consts, checker, next, paramStrings);
          if (resolved !== null) return resolved;
        }
      }
    }
    const propInit = findObjectPropertyInit(unwrapped.expression, unwrapped.name.text, consts, seen);
    if (propInit) {
      const guard = `prop:${unwrapped.getText()}`;
      if (!seen.has(guard)) {
        const next = new Set(seen);
        next.add(guard);
        return resolveStaticString(propInit, consts, checker, next, paramStrings);
      }
    }
    return null;
  }
  if (ts.isElementAccessExpression(unwrapped) && unwrapped.argumentExpression) {
    if (checker) {
      const t = checker.getTypeAtLocation(unwrapped);
      if (t.isStringLiteral()) return t.value;
    }
    const propName = resolveStaticString(unwrapped.argumentExpression, consts, checker, seen, paramStrings);
    if (propName !== null) {
      const propInit = findObjectPropertyInit(unwrapped.expression, propName, consts, seen);
      if (propInit) {
        const guard = `elem:${unwrapped.getText()}`;
        if (!seen.has(guard)) {
          const next = new Set(seen);
          next.add(guard);
          return resolveStaticString(propInit, consts, checker, next, paramStrings);
        }
      }
    }
    return null;
  }
  if (checker) {
    const t = checker.getTypeAtLocation(unwrapped);
    if (t.isStringLiteral()) return t.value;
  }
  return null;
}

function isMutatingSqlText(sql: string | null): boolean {
  if (sql === null) return false;
  const stripped = sql.replace(/--[^\n]*/g, ' ').trim();
  if (/^(SELECT|EXPLAIN|PRAGMA)\b/i.test(stripped)) return false;
  return MUTATING_SQL.test(stripped);
}

/** The verb is missing, so this can be a write: `build() + ' RETURNING id'`, also after a comment. */
function isUnreadableSqlText(sql: string | null): boolean {
  return sql === null || /^[\s;]*\?/.test(sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' '));
}

function typeNameIncludes(checker: ts.TypeChecker, type: ts.Type, names: readonly string[]): boolean {
  const text = checker.typeToString(type);
  if (names.some((name) => text.includes(name))) return true;
  const symbolName = type.getSymbol()?.getName() ?? type.aliasSymbol?.getName() ?? '';
  if (names.some((name) => symbolName.includes(name))) return true;
  if (type.isUnionOrIntersection()) {
    return type.types.some((member) => typeNameIncludes(checker, member, names));
  }
  return false;
}

function hasPropertyNames(type: ts.Type, required: readonly string[]): boolean {
  const props = new Set(type.getProperties().map((p) => p.getName()));
  return required.every((name) => props.has(name));
}

function findPrepareSqlArgInCallback(
  fn: ts.FunctionLikeDeclaration,
  consts: Map<string, ts.Expression>,
  checker: ts.TypeChecker | undefined,
  seen: Set<string>,
): ts.Expression | null {
  if (!fn.body) return null;
  if (!ts.isBlock(fn.body)) {
    return findPrepareSqlArg(fn.body, consts, checker, seen);
  }
  let found: ts.Expression | null = null;
  const walk = (n: ts.Node) => {
    if (found) return;
    if (ts.isReturnStatement(n) && n.expression) {
      found = findPrepareSqlArg(n.expression, consts, checker, seen);
      return;
    }
    if (ts.isFunctionLike(n) && n !== fn) return;
    ts.forEachChild(n, walk);
  };
  walk(fn.body);
  return found;
}

function findPrepareSqlArgInIterable(
  iterExpr: ts.Expression,
  consts: Map<string, ts.Expression>,
  checker: ts.TypeChecker | undefined,
  seen: Set<string>,
): ts.Expression | null {
  const unwrapped = unwrapExpression(iterExpr);
  if (ts.isIdentifier(unwrapped)) {
    const guard = `iter:${unwrapped.text}`;
    if (seen.has(guard)) return null;
    const init = consts.get(unwrapped.text);
    if (!init) return null;
    const next = new Set(seen);
    next.add(guard);
    return findPrepareSqlArgInIterable(init, consts, checker, next);
  }
  if (ts.isArrayLiteralExpression(unwrapped)) {
    for (const elem of unwrapped.elements) {
      if (ts.isSpreadElement(elem)) {
        const found = findPrepareSqlArgInIterable(elem.expression, consts, checker, seen);
        if (found) return found;
      } else {
        const found = findPrepareSqlArg(elem, consts, checker, seen);
        if (found) return found;
      }
    }
    return null;
  }
  if (ts.isCallExpression(unwrapped) && ts.isPropertyAccessExpression(unwrapped.expression)) {
    const m = unwrapped.expression.name.text;
    if ((m === 'map' || m === 'flatMap') && unwrapped.arguments.length >= 1) {
      const cb = unwrapExpression(unwrapped.arguments[0]);
      if (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) {
        const found = findPrepareSqlArgInCallback(cb, consts, checker, seen);
        if (found) return found;
      }
    }
    if (m === 'filter' || m === 'slice' || m === 'concat') {
      return findPrepareSqlArgInIterable(unwrapped.expression.expression, consts, checker, seen);
    }
  }
  return null;
}

function findPrepareSqlArg(
  expr: ts.Expression,
  consts: Map<string, ts.Expression>,
  checker?: ts.TypeChecker,
  seen = new Set<string>(),
): ts.Expression | null {
  const unwrapped = unwrapExpression(expr);
  if (ts.isIdentifier(unwrapped)) {
    if (seen.has(unwrapped.text)) return null;
    const init = consts.get(unwrapped.text);
    if (init) {
      const next = new Set(seen);
      next.add(unwrapped.text);
      return findPrepareSqlArg(init, consts, checker, next);
    }
    if (checker) {
      const sym = checker.getSymbolAtLocation(unwrapped);
      const decl = sym?.valueDeclaration;
      if (decl && ts.isVariableDeclaration(decl) && decl.parent && ts.isVariableDeclarationList(decl.parent) && ts.isForOfStatement(decl.parent.parent)) {
        const next = new Set(seen);
        next.add(unwrapped.text);
        return findPrepareSqlArgInIterable(decl.parent.parent.expression, consts, checker, next);
      }
      if (decl && ts.isParameter(decl) && (ts.isArrowFunction(decl.parent) || ts.isFunctionExpression(decl.parent))) {
        const cbCall = decl.parent.parent;
        if (ts.isCallExpression(cbCall) && ts.isPropertyAccessExpression(cbCall.expression)) {
          const m = cbCall.expression.name.text;
          if (m === 'map' || m === 'forEach' || m === 'flatMap') {
            const next = new Set(seen);
            next.add(unwrapped.text);
            return findPrepareSqlArgInIterable(cbCall.expression.expression, consts, checker, next);
          }
        }
      }
    }
    return null;
  }
  if (ts.isCallExpression(unwrapped) && ts.isPropertyAccessExpression(unwrapped.expression)) {
    if (unwrapped.expression.name.text === 'prepare' && unwrapped.arguments.length >= 1) {
      return unwrapped.arguments[0];
    }
    return findPrepareSqlArg(unwrapped.expression.expression, consts, checker, seen);
  }
  return null;
}

function enclosingObjectOwnerName(node: ts.Node): string | null {
  let ancestor: ts.Node | undefined = node.parent;
  while (ancestor) {
    if (ts.isFunctionDeclaration(ancestor) && ancestor.name) return ancestor.name.text;
    if (ts.isVariableDeclaration(ancestor) && ts.isIdentifier(ancestor.name)) return ancestor.name.text;
    if (ts.isExportAssignment(ancestor)) return 'default';
    ancestor = ancestor.parent;
  }
  return null;
}

type WriteOwner = { node: ts.Node; symbol: string; isAsync: boolean };

function containsAsyncFunction(node: ts.Node): boolean {
  if (ts.isFunctionLike(node) && ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) return true;
  return ts.forEachChild(node, containsAsyncFunction) ?? false;
}

/** Class members other than methods and constructors: properties, getters, setters and static blocks. */
function classMemberOwner(node: ts.Node): WriteOwner | null {
  if (!ts.isClassLike(node.parent)) return null;
  const cls = node.parent.name ? node.parent.name.text : 'AnonymousClass';
  if (ts.isPropertyDeclaration(node)) {
    const name = node.name.getText().replace(/^['"]|['"]$/g, '');
    return { node, symbol: `${cls}.${name}`, isAsync: containsAsyncFunction(node) };
  }
  if (ts.isAccessor(node)) {
    const name = node.name.getText().replace(/^['"]|['"]$/g, '');
    return { node, symbol: `${cls}.${ts.isGetAccessor(node) ? 'get' : 'set'} ${name}`, isAsync: false };
  }
  if (ts.isClassStaticBlockDeclaration(node)) return { node, symbol: `${cls}.static`, isAsync: false };
  return null;
}

/** Owner for code outside every named function, so that a write there is reported and not dropped. */
function moduleLevelOwner(node: ts.Node): WriteOwner {
  let cur = node;
  while (!ts.isSourceFile(cur.parent)) {
    if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name) && ts.isSourceFile(cur.parent.parent.parent)) {
      return { node: cur, symbol: cur.name.text, isAsync: containsAsyncFunction(cur) };
    }
    cur = cur.parent;
  }
  return { node: cur, symbol: ts.isExportAssignment(cur) ? 'default' : '<module>', isAsync: containsAsyncFunction(cur) };
}

function enclosingNamedFunction(node: ts.Node): WriteOwner | null {
  let cur: ts.Node | undefined = node;
  while (cur) {
    const member = cur.parent && classMemberOwner(cur);
    if (member) return member;
    if (ts.isMethodDeclaration(cur) || ts.isConstructorDeclaration(cur)) {
      const parent = cur.parent;
      const name = ts.isConstructorDeclaration(cur) ? 'constructor' : cur.name.getText().replace(/^['"]|['"]$/g, '');
      const isAsync = !!cur.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
      if (ts.isClassLike(parent)) {
        const cls = parent.name ? parent.name.text : 'AnonymousClass';
        return { node: cur, symbol: `${cls}.${name}`, isAsync };
      }
      if (ts.isObjectLiteralExpression(parent)) {
        const owner = enclosingObjectOwnerName(parent);
        return { node: cur, symbol: owner ? `${owner}.${name}` : `AnonymousObject.${name}`, isAsync };
      }
      return { node: cur, symbol: `AnonymousClass.${name}`, isAsync };
    }
    if (ts.isFunctionDeclaration(cur) && cur.name) {
      const isAsync = !!cur.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
      return { node: cur, symbol: cur.name.text, isAsync };
    }
    if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) {
      const parent: ts.Node = cur.parent;
      if (ts.isCallExpression(parent) && ts.isPropertyAccessExpression(parent.expression)) {
        if (INLINE_CALLBACK_WRAPPERS.has(parent.expression.name.text)) {
          cur = parent.parent;
          continue;
        }
      }
      if (ts.isCallExpression(parent) && ts.isIdentifier(parent.expression)) {
        if (INLINE_CALLBACK_WRAPPERS.has(parent.expression.text)) {
          cur = parent.parent;
          continue;
        }
      }
      if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
        let ancestor: ts.Node | undefined = parent.parent;
        let insideNamed = false;
        while (ancestor) {
          if (ts.isMethodDeclaration(ancestor) || ts.isFunctionDeclaration(ancestor) || ts.isConstructorDeclaration(ancestor)) {
            insideNamed = true;
            break;
          }
          ancestor = ancestor.parent;
        }
        if (!insideNamed) {
          const isAsync = !!cur.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
          return { node: cur, symbol: parent.name.text, isAsync };
        }
      }
      if (ts.isPropertyAssignment(parent)) {
        let ancestor: ts.Node | undefined = parent.parent;
        let enclosingExport: string | null = null;
        while (ancestor) {
          if (ts.isFunctionDeclaration(ancestor) && ancestor.name) {
            enclosingExport = ancestor.name.text;
            break;
          }
          if (ts.isVariableDeclaration(ancestor) && ts.isIdentifier(ancestor.name)) {
            enclosingExport = ancestor.name.text;
            break;
          }
          if (ts.isExportAssignment(ancestor)) {
            enclosingExport = 'default';
            break;
          }
          ancestor = ancestor.parent;
        }
        const propName = parent.name.getText().replace(/^['"]|['"]$/g, '');
        const isAsync = !!cur.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
        return { node: cur, symbol: enclosingExport ? `${enclosingExport}.${propName}` : propName, isAsync };
      }
    }
    cur = cur.parent;
  }
  return null;
}

/** The innermost function that holds the node. A callback of `map`, `then`, `transaction` and the like runs as part of the function around it. */
function runningFunction(node: ts.Node, boundary: ts.Node): ts.Node {
  let cur = node.parent;
  while (cur && cur !== boundary) {
    const inline = ts.isCallExpression(cur.parent) && cur.parent.expression !== cur && INLINE_CALLBACK_WRAPPERS.has(calledName(cur.parent));
    if (ts.isFunctionLike(cur) && !inline) return cur;
    cur = cur.parent;
  }
  return boundary;
}

/** The second node is in a callback that the first call receives, so the called helper decides when it runs. */
function isInCallbackOf(call: ts.Node, node: ts.Node): boolean {
  if (!ts.isCallExpression(call)) return false;
  for (let cur = node; cur.parent; cur = cur.parent) {
    if (cur.parent === call) return (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) && call.expression !== cur;
  }
  return false;
}

function enclosingAtomicRegion(node: ts.Node, boundary: ts.Node): string | null {
  let cur: ts.Node | undefined = node.parent;
  while (cur && cur !== boundary) {
    if (ts.isCallExpression(cur)) {
      const expr = cur.expression;
      const name = ts.isPropertyAccessExpression(expr)
        ? expr.name.text
        : ts.isIdentifier(expr)
          ? expr.text
          : '';
      if (ATOMIC_WRAPPER_NAMES.has(name) || name === 'batch') {
        return `${name}@${cur.getStart()}`;
      }
    }
    cur = cur.parent;
  }
  return null;
}

/** A Durable Object transaction cannot roll back R2, D1, S3, a queue or an RPC, so a write to one of them is its own step. */
function atomicRegionFor(region: string | null, stores: Iterable<StoreKind>): string | null {
  if (region?.startsWith('transaction') && ![...stores].every((s) => TRANSACTION_STORES.has(s))) return null;
  return region;
}

/** Writes through one transaction object commit together, also in a helper that receives it. */
function transactionObjectRegion(call: ts.CallExpression, checker: ts.TypeChecker): string | null {
  if (!ts.isPropertyAccessExpression(call.expression)) return null;
  const receiver = call.expression.expression;
  if (!typeNameIncludes(checker, checker.getTypeAtLocation(receiver), ['DurableObjectTransaction'])) return null;
  const decl = checker.getSymbolAtLocation(receiver)?.valueDeclaration;
  return `transaction:${receiver.getText()}@${decl?.getStart() ?? ''}`;
}

function usedClassAccessor(node: ts.PropertyAccessExpression, checker: ts.TypeChecker): ts.AccessorDeclaration | null {
  const accessors = checker.getSymbolAtLocation(node.name)?.declarations?.filter(ts.isAccessor);
  if (!accessors?.length) return null;
  const { parent } = node;
  const assigned = ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
  const used = accessors.find(assigned ? ts.isSetAccessor : ts.isGetAccessor);
  return used && ts.isClassLike(used.parent) ? used : null;
}

/** The function that a name refers to, also through `const save = saveOne` or `{ save: saveOne }`. */
function namedFunction(arg: ts.Expression, checker: ts.TypeChecker, seen = new Set<ts.Node>()): ts.SignatureDeclaration | null {
  const name = unwrapExpression(arg);
  if (ts.isConditionalExpression(name)) return namedFunction(name.whenTrue, checker, seen) ?? namedFunction(name.whenFalse, checker, seen);
  if (!ts.isIdentifier(name) && !ts.isPropertyAccessExpression(name)) return null;
  let symbol = checker.getSymbolAtLocation(name);
  if (symbol?.valueDeclaration && ts.isShorthandPropertyAssignment(symbol.valueDeclaration)) {
    symbol = checker.getShorthandAssignmentValueSymbol(symbol.valueDeclaration);
  }
  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  const decl = symbol?.valueDeclaration;
  if (!decl || seen.has(decl)) return null;
  seen.add(decl);
  if (ts.isFunctionDeclaration(decl) || ts.isMethodDeclaration(decl)) return decl;
  if (!(ts.isVariableDeclaration(decl) || ts.isPropertyDeclaration(decl) || ts.isPropertyAssignment(decl)) || !decl.initializer) return null;
  const init = unwrapExpression(decl.initializer);
  return ts.isArrowFunction(init) || ts.isFunctionExpression(init) ? init : namedFunction(init, checker, seen);
}

/** The possible callbacks of one argument. Only one side of `f ? one : two` runs. */
function callbackChoices(arg: ts.Expression): ts.Expression[] {
  const choice = unwrapExpression(arg);
  return ts.isConditionalExpression(choice) ? [choice.whenTrue, choice.whenFalse].flatMap(callbackChoices) : [arg];
}

/** The call starts work that goes on after it returns, whether or not the caller awaits it there. */
function returnsPromise(node: ts.Node, decl: ts.Node, checker: ts.TypeChecker): boolean {
  const isPromise = (type: ts.Type): boolean => (type.isUnion() ? type.types.some(isPromise) : !!checker.getPropertyOfType(type, 'then'));
  if (ts.isCallExpression(node) || ts.isAccessor(decl)) return isPromise(checker.getTypeAtLocation(node));
  const signature = ts.isFunctionLike(decl) ? checker.getSignatureFromDeclaration(decl) : undefined;
  return !!signature && isPromise(checker.getReturnTypeOfSignature(signature));
}

/** Synchronous Durable Object writes commit together only until the next await. */
function awaitBetween(a: ts.Node, b: ts.Node, boundary: ts.Node): boolean {
  const [from, to] = a.getEnd() <= b.getStart() ? [a.getEnd(), b.getStart()] : [b.getEnd(), a.getStart()];
  const visit = (n: ts.Node): boolean =>
    (ts.isAwaitExpression(n) && n.getEnd() > from && n.getEnd() <= to) || (ts.forEachChild(n, visit) ?? false);
  return visit(boundary);
}

/** An await that suspends one function around both nodes. An await in some other closure between them does not count. */
function suspendsBetween(a: ts.Node, b: ts.Node, boundary: ts.Node): boolean {
  const [from, to] = a.getEnd() <= b.getStart() ? [a.getEnd(), b.getStart()] : [b.getEnd(), a.getStart()];
  const visit = (n: ts.Node, fn: ts.Node): boolean => {
    if (ts.isAwaitExpression(n) && n.getEnd() > from && n.getEnd() <= to && fn.pos <= Math.min(a.pos, b.pos) && fn.end >= Math.max(a.end, b.end)) return true;
    return ts.forEachChild(n, (child) => visit(child, ts.isFunctionLike(n) ? n : fn)) ?? false;
  };
  return visit(boundary, boundary);
}

/** The node is in an async callback, although the named function around it is not async: `return work.run(async () => ...)`. */
function isInAsyncCallback(node: ts.Node, boundary: ts.Node): boolean {
  for (let cur = node.parent; cur && cur !== boundary; cur = cur.parent) {
    if ((ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) && cur.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) return true;
  }
  return false;
}

function isInsideBatchCall(node: ts.Node, boundary: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur && cur !== boundary) {
    if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression) && cur.expression.name.text === 'batch') {
      return true;
    }
    cur = cur.parent;
  }
  return false;
}

function isAwaited(node: ts.Node, boundary: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur && cur !== boundary) {
    if (ts.isAwaitExpression(cur)) return true;
    if (ts.isStatement(cur) || ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) break;
    cur = cur.parent;
  }
  return false;
}

function isPromiseChained(node: ts.Node, boundary: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur && cur !== boundary) {
    if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
      const m = cur.expression.name.text;
      if (m === 'then' || m === 'catch' || m === 'finally') return true;
    }
    cur = cur.parent;
  }
  return false;
}

function isInsideLoop(node: ts.Node, boundary: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur && cur !== boundary) {
    if (ts.isForStatement(cur) || ts.isForOfStatement(cur) || ts.isForInStatement(cur) || ts.isWhileStatement(cur) || ts.isDoStatement(cur)) {
      return true;
    }
    if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
      const m = cur.expression.name.text;
      if (m === 'map' || m === 'forEach' || m === 'flatMap') return true;
    }
    cur = cur.parent;
  }
  return false;
}

/** Runs once per pass of a loop that also awaits, so each pass commits on its own. A transaction around the loop makes it one commit. */
function isInLoopWithAwait(node: ts.Node, boundary: ts.Node): boolean {
  const awaits = (n: ts.Node | undefined): boolean =>
    !!n && !ts.isFunctionLike(n) && (ts.isAwaitExpression(n) || (ts.isForOfStatement(n) && !!n.awaitModifier) || (ts.forEachChild(n, awaits) ?? false));
  let found = false;
  let suspends = false; // The write is in a callback that awaits, so a loop around the callback starts separate commits.
  let prev = node;
  for (let cur: ts.Node | undefined = node.parent; cur && prev !== boundary; prev = cur, cur = cur.parent) {
    if (prev !== node && (ts.isArrowFunction(prev) || ts.isFunctionExpression(prev))) suspends ||= awaits(prev.body);
    if (suspends && ts.isIterationStatement(cur, false)) found = true;
    if (ts.isForStatement(cur)) found ||= prev !== cur.initializer && [cur.condition, cur.incrementor, cur.statement].some(awaits);
    else if (ts.isForOfStatement(cur) || ts.isForInStatement(cur)) found ||= prev === cur.statement && (awaits(cur.statement) || (ts.isForOfStatement(cur) && !!cur.awaitModifier));
    else if (ts.isWhileStatement(cur) || ts.isDoStatement(cur)) found ||= awaits(cur.expression) || awaits(cur.statement);
    else if (ts.isCallExpression(cur) && (ts.isArrowFunction(prev) || ts.isFunctionExpression(prev))) {
      const name = calledName(cur);
      if (ATOMIC_WRAPPER_NAMES.has(name)) found = suspends = false;
      else if (name === 'map' || name === 'forEach' || name === 'flatMap') found ||= suspends;
    }
  }
  return found;
}

function calledName(call: ts.CallExpression): string {
  const expr = call.expression;
  return ts.isPropertyAccessExpression(expr) ? expr.name.text : ts.isIdentifier(expr) ? expr.text : '';
}

function statementAlwaysExits(stmt: ts.Statement): boolean {
  if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) return true;
  if (ts.isBlock(stmt)) {
    return stmt.statements.some((s) => statementAlwaysExits(s));
  }
  if (ts.isIfStatement(stmt) && stmt.elseStatement) {
    return statementAlwaysExits(stmt.thenStatement) && statementAlwaysExits(stmt.elseStatement);
  }
  return false;
}

function areMutuallyExclusive(a: ts.Node, b: ts.Node, boundary: ts.Node): boolean {
  const ancestorsOf = (n: ts.Node): ts.Node[] => {
    const list: ts.Node[] = [];
    let cur: ts.Node | undefined = n;
    while (cur && cur !== boundary) {
      list.push(cur);
      cur = cur.parent;
    }
    return list;
  };
  const ancA = ancestorsOf(a);
  const setA = new Set(ancA);
  let cur: ts.Node | undefined = b;
  let prevB: ts.Node = b;
  while (cur && cur !== boundary) {
    if (setA.has(cur)) {
      const idx = ancA.indexOf(cur);
      const branchA = idx > 0 ? ancA[idx - 1] : a;
      const branchB = prevB;
      if (branchA === branchB) return false;
      if (ts.isIfStatement(cur)) {
        return (
          (branchA === cur.thenStatement && branchB === cur.elseStatement) ||
          (branchB === cur.thenStatement && branchA === cur.elseStatement)
        );
      }
      if (ts.isConditionalExpression(cur)) {
        return (
          (branchA === cur.whenTrue && branchB === cur.whenFalse) ||
          (branchB === cur.whenTrue && branchA === cur.whenFalse)
        );
      }
      if (ts.isCaseBlock(cur) && ts.isCaseOrDefaultClause(branchA) && ts.isCaseOrDefaultClause(branchB)) {
        return true;
      }
      if (ts.isBlock(cur)) {
        const stmts = cur.statements;
        const idxA = stmts.indexOf(branchA as ts.Statement);
        const idxB = stmts.indexOf(branchB as ts.Statement);
        if (idxA >= 0 && idxB >= 0) {
          const [first, second] = idxA < idxB ? [stmts[idxA], stmts[idxB]] : [stmts[idxB], stmts[idxA]];
          if (ts.isIfStatement(first) && !first.elseStatement && statementAlwaysExits(first.thenStatement)) {
            return true;
          }
          if (statementAlwaysExits(first) && second) return true;
        }
      }
      return false;
    }
    prevB = cur;
    cur = cur.parent;
  }
  return false;
}

function classifyWriteCall(
  call: ts.CallExpression,
  checker: ts.TypeChecker,
  consts: Map<string, ts.Expression>,
  relFile: string,
  boundary: ts.Node,
  paramStrings?: ParamStringMap,
): { store: StoreKind; operation: string } | null {
  const expr = call.expression;

  if (ts.isIdentifier(expr)) {
    const name = expr.text;
    if (name === 'deleteS3Object') return { store: 's3', operation: 'deleteS3Object' };
    if (name === 's3Request' && call.arguments.length >= 2) {
      const method = resolveStaticString(call.arguments[1], consts, checker);
      if (method && ['PUT', 'POST', 'DELETE'].includes(method.toUpperCase())) {
        return { store: 's3', operation: `s3Request(${method.toUpperCase()})` };
      }
      if (method === null) return { store: 's3', operation: 's3Request(dynamic)' };
    }
    if (relFile === 'packages/link-storage/src/s3.ts') {
      if (name === 'fetcher') return { store: 's3', operation: 's3Request.fetcher' };
      if (name === 'send' && call.arguments.length >= 1) {
        const method = resolveStaticString(call.arguments[0], consts, checker);
        if (method === 'DELETE') return { store: 's3', operation: 'deleteS3Object(DELETE)' };
      }
    }
    if (relFile === 'packages/link-storage/src/check.ts') {
      if (name === 'call' && call.arguments.length >= 2) {
        const method = resolveStaticString(call.arguments[1], consts, checker);
        if (method && ['PUT', 'POST', 'DELETE'].includes(method.toUpperCase())) {
          return { store: 's3', operation: `s3.check(${method.toUpperCase()})` };
        }
      }
      if (name === 'deleteProbe') return { store: 's3', operation: 's3.check(DELETE)' };
    }
    if (name === 'deliver' && relFile === 'workers/mail-backend/src/send-quota.ts') {
      return { store: 'alerts', operation: 'mailAlert()()' };
    }
    if (name === 'remove' && relFile === 'workers/mail-backend/src/sweep-ledger.ts') {
      return { store: 's3', operation: 'deleteGeneration' };
    }
    return null;
  }

  if (ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === 'mailAlert') {
    return { store: 'alerts', operation: 'mailAlert()()' };
  }

  if (!ts.isPropertyAccessExpression(expr)) return null;
  const receiver = expr.expression;
  const method = expr.name.text;
  const recvType = checker.getTypeAtLocation(receiver);

  // 1. DO SQLite: SqlStorage.exec(...)
  if (method === 'exec' && typeNameIncludes(checker, recvType, ['SqlStorage'])) {
    const sqlText = call.arguments.length > 0 ? resolveStaticString(call.arguments[0], consts, checker, new Set(), paramStrings) : null;
    if (isUnreadableSqlText(sqlText) && !isMutatingSqlText(sqlText) && call.arguments.length > 0) {
      const raw = call.arguments[0].getText();
      if (/SCHEMA|LEDGER|INDEX/i.test(raw)) return { store: 'do_sql', operation: `sql.exec(${raw})` };
      // SQL we cannot read counts as a write.
      return { store: 'do_sql', operation: 'sql.exec(dynamic)' };
    }
    if (isMutatingSqlText(sqlText)) {
      const verb = sqlText!.trim().split(/\s+/, 2).join(' ').slice(0, 48);
      return { store: 'do_sql', operation: `sql.exec(${verb})` };
    }
    return null;
  }

  // 2. DO KV & Alarms: DurableObjectStorage, the object passed to storage.transaction(), and synchronous storage.kv
  if (DO_SYNC_KV_METHODS.has(method) && typeNameIncludes(checker, recvType, ['SyncKvStorage'])) {
    return { store: 'do_sync_kv', operation: `storage.kv.${method}` };
  }
  if (typeNameIncludes(checker, recvType, ['DurableObjectStorage', 'DurableObjectTransaction'])) {
    if (DO_KV_METHODS.has(method)) return { store: 'do_kv', operation: `storage.${method}` };
    if (DO_ALARM_METHODS.has(method)) return { store: 'do_alarm', operation: `storage.${method}` };
  }

  // 3. R2: R2MultipartUpload and R2Bucket
  if (R2_MULTIPART_METHODS.has(method) && typeNameIncludes(checker, recvType, ['R2MultipartUpload'])) {
    return { store: 'r2', operation: `r2.multipart.${method}` };
  }
  if (R2_WRITE_METHODS.has(method) && (typeNameIncludes(checker, recvType, ['R2Bucket', 'Bucket']) || hasPropertyNames(recvType, ['put', 'get']))) {
    const recvText = receiver.getText();
    if (
      typeNameIncludes(checker, recvType, ['R2Bucket']) ||
      recvText.includes('MAIL_STATE') ||
      recvText.includes('bucket')
    ) {
      if (!typeNameIncludes(checker, recvType, ['LinkMultipart', 'Kofra', 'MailObjects', 'ObjectStore', 'InboundPorts'])) {
        return { store: 'r2', operation: `r2.${method}` };
      }
    }
  }

  // 4. D1 & LinkDatabase: batch, exec, mutating prepare(...).run/all/first & mutating prepare(...) builders
  if (method === 'batch' && (typeNameIncludes(checker, recvType, ['D1Database', 'LinkDatabase']) || hasPropertyNames(recvType, ['prepare', 'batch']))) {
    return { store: 'd1', operation: 'd1.batch' };
  }
  if (method === 'exec' && (typeNameIncludes(checker, recvType, ['D1Database', 'LinkDatabase']) || hasPropertyNames(recvType, ['prepare', 'exec']))) {
    const sqlText = call.arguments.length > 0 ? resolveStaticString(call.arguments[0], consts, checker, new Set(), paramStrings) : null;
    if (isUnreadableSqlText(sqlText) || isMutatingSqlText(sqlText)) {
      const verb = isMutatingSqlText(sqlText) ? sqlText!.trim().split(/\s+/, 2).join(' ').slice(0, 48) : 'dynamic';
      return { store: 'd1', operation: `d1.exec(${verb})` };
    }
    return null;
  }
  if (method === 'run' || method === 'all' || method === 'first' || method === 'raw') {
    const sqlArg = findPrepareSqlArg(receiver, consts, checker);
    const isPreparedStmt =
      typeNameIncludes(checker, recvType, ['D1PreparedStatement', 'LinkStatement']) ||
      hasPropertyNames(recvType, ['run', 'bind']) ||
      sqlArg !== null;
    if (isPreparedStmt) {
      const sqlText = sqlArg ? resolveStaticString(sqlArg, consts, checker, new Set(), paramStrings) : null;
      if (isMutatingSqlText(sqlText)) {
        const verb = sqlText!.trim().split(/\s+/, 2).join(' ').slice(0, 48);
        return { store: 'd1', operation: `d1.${method}(${verb})` };
      }
      if (method === 'run' && isUnreadableSqlText(sqlText)) {
        return { store: 'd1', operation: 'd1.run(dynamic)' };
      }
      return null;
    }
  }
  if (method === 'prepare' && (typeNameIncludes(checker, recvType, ['D1Database', 'LinkDatabase', 'D1DatabaseSession']) || hasPropertyNames(recvType, ['prepare']))) {
    let cur: ts.Node = call.parent;
    while (ts.isPropertyAccessExpression(cur) || ts.isCallExpression(cur)) {
      if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
        const m = cur.expression.name.text;
        if (m === 'run' || m === 'all' || m === 'first' || m === 'raw') return null;
      }
      cur = cur.parent;
    }
    if (isInsideBatchCall(call, boundary)) return null;
    const sqlText = call.arguments.length > 0 ? resolveStaticString(call.arguments[0], consts, checker, new Set(), paramStrings) : null;
    if (isMutatingSqlText(sqlText)) {
      const verb = sqlText!.trim().split(/\s+/, 2).join(' ').slice(0, 48);
      return { store: 'd1', operation: `d1.prepare(${verb})` };
    }
    return null;
  }

  // 5. Queue: Queue.send / sendBatch
  if (QUEUE_WRITE_METHODS.has(method) && (typeNameIncludes(checker, recvType, ['Queue', 'NoticeBatchProducer']) || receiver.getText().endsWith('.queue') || receiver.getText().endsWith('SEND') || receiver.getText().endsWith('DELIVER'))) {
    return { store: 'queue', operation: `queue.${method}` };
  }
  if ((method === 'send' || method === 'enqueue' || method === 'notify') && typeNameIncludes(checker, recvType, ['InboundPorts', 'ReconcilePorts', 'HandoffPorts', 'ConsumerPorts'])) {
    return { store: 'queue', operation: `ports.${method}` };
  }
  if (method === 'storeResult' && typeNameIncludes(checker, recvType, ['ConsumerPorts'])) {
    return { store: 'd1', operation: 'ports.storeResult' };
  }
  if (method === 'publishThrough' && typeNameIncludes(checker, recvType, ['DispatchPorts', 'SendPorts'])) {
    return { store: 'r2', operation: 'ports.publishThrough' };
  }

  // 6. Alerts: AlertBinding.fetch or ports.alert / ports.sendAlert
  if (method === 'fetch' && typeNameIncludes(checker, recvType, ['AlertBinding'])) {
    return { store: 'alerts', operation: 'alerts.fetch' };
  }
  if ((method === 'alert' || method === 'sendAlert') && typeNameIncludes(checker, recvType, ['ReconcilePorts', 'SendPorts', 'DispatchPorts'])) {
    return { store: 'alerts', operation: `ports.${method}` };
  }

  // 7. Email provider: EmailBinding.send
  if (method === 'send' && typeNameIncludes(checker, recvType, ['EmailBinding'])) {
    return { store: 'email', operation: 'email.send' };
  }

  // 8. SendQuota RPC
  if (QUOTA_WRITE_METHODS.has(method) && typeNameIncludes(checker, recvType, ['QuotaPort', 'SendQuota'])) {
    return { store: 'quota_rpc', operation: `quota.${method}` };
  }

  // 9. Sweeper RPC
  if (
    SWEEPER_WRITE_METHODS.has(method) &&
    (typeNameIncludes(checker, recvType, ['Sweeper', 'SweeperReferences', 'HandoffSweeper', 'MailboxObjects', 'ObjectStore', 'RestorePorts', 'DeliveryPorts', 'InboundPorts']) ||
      receiver.getText().includes('sweeper') ||
      receiver.getText().includes('refs'))
  ) {
    if (method === 'release' && typeNameIncludes(checker, recvType, ['QuotaPort', 'SendQuota'])) {
      return { store: 'quota_rpc', operation: 'quota.release' };
    }
    if (typeNameIncludes(checker, recvType, ['SweepLedger'])) {
      return null;
    }
    return { store: 'sweeper_rpc', operation: `sweeper.${method}` };
  }

  // 10. S3 / Object store writes
  if (
    S3_OBJECT_WRITE_METHODS.has(method) &&
    (typeNameIncludes(checker, recvType, ['LinkMultipart', 'Kofra', 'MailObjects', 'MailboxObjects', 'HandoffPorts', 'InboundPorts', 'SendPorts', 'AwsClient']) ||
      (relFile.endsWith('kofra.ts') && method === 'fetch') ||
      (relFile.endsWith('s3.ts') && method === 'fetch'))
  ) {
    if (!typeNameIncludes(checker, recvType, ['Map', 'Set', 'Headers', 'URLSearchParams'])) {
      return { store: 's3', operation: `s3.${method}` };
    }
  }
  if ((relFile.endsWith('kofra.ts') || relFile.endsWith('s3.ts')) && method === 'fetch' && typeNameIncludes(checker, recvType, ['AwsClient'])) {
    return { store: 's3', operation: 's3.fetch' };
  }

  // 11. Mailbox cross-DO RPC writes
  if (
    MAILBOX_RPC_WRITE_METHODS.has(method) &&
    (typeNameIncludes(checker, recvType, ['Mailbox', 'ConsumerMailbox', 'SendMailbox', 'DurableObjectStub']) ||
      (method === 'operatorRevokeLink' && hasPropertyNames(recvType, ['operatorRevokeLink'])))
  ) {
    if (receiver.kind !== ts.SyntaxKind.ThisKeyword) {
      return { store: 'mailbox_rpc', operation: `mailbox.${method}` };
    }
  }
  if (method === 'index' && typeNameIncludes(checker, recvType, ['DeliveryPorts'])) {
    return { store: 'mailbox_rpc', operation: 'ports.index' };
  }
  if (method === 'insert' && typeNameIncludes(checker, recvType, ['InboundPorts'])) {
    return { store: 'd1', operation: 'ports.insert' };
  }
  if (method === 'fence' && typeNameIncludes(checker, recvType, ['RestorePorts'])) {
    return { store: 'd1', operation: 'ports.fence' };
  }

  return null;
}

export function analyzeDurableWrites(root: string, extraFiles: Record<string, string> = {}): AnalysisResult {
  const program = loadProgram(root, extraFiles);
  const checker = program.getTypeChecker();

  const allWrites: WriteSite[] = [];
  const fnMap = new Map<
    string,
    {
      node: ts.Node;
      file: string;
      line: number;
      symbol: string;
      isAsync: boolean;
      writes: Array<{ site: WriteSite; callNode: ts.CallExpression }>;
      callees: Set<string>;
      callSites: Array<{ targetId: string; callNode: ts.Node; awaited: boolean; returnsPromise: boolean; asCallback: boolean; atomicRegion: string | null }>;
      hasBannedPostCommitRelease: boolean;
    }
  >();

  let restorePortsHasRelease = false;

  const ensureFn = (
    fnNode: ts.Node,
    relFile: string,
    symbol: string,
    isAsync: boolean,
  ) => {
    const id = `${relFile}#${symbol}`;
    let entry = fnMap.get(id);
    if (!entry) {
      const line = fnNode.getSourceFile().getLineAndCharacterOfPosition(fnNode.getStart()).line + 1;
      entry = {
        node: fnNode,
        file: relFile,
        line,
        symbol,
        isAsync,
        writes: [],
        callees: new Set(),
        callSites: [],
        hasBannedPostCommitRelease: false,
      };
      fnMap.set(id, entry);
    }
    return entry;
  };

  // Pre-pass: collect the static strings that callers in the target files pass to function parameters, so that helpers
  // like internal-handoff.ts#takePages(ports, statement, now) resolve their SQL parameter. Each round reads through one
  // more helper. A parameter that still has an unreadable caller stays `open`, and its SQL counts as a write.
  const passedArgs: Array<{ param: ts.ParameterDeclaration; arg: ts.Expression; consts: Map<string, ts.Expression> }> = [];
  for (const sf of program.getSourceFiles()) {
    const rel = relPosix(root, sf.fileName);
    if (!isTargetFile(rel)) continue;
    const moduleConsts = collectModuleConsts(sf);
    const scopeConstCache = new Map<ts.Node, Map<string, ts.Expression>>();
    const getScopeConsts = (fnNode: ts.Node) => {
      let cached = scopeConstCache.get(fnNode);
      if (!cached) {
        cached = collectScopeConsts(fnNode, moduleConsts);
        scopeConstCache.set(fnNode, cached);
      }
      return cached;
    };
    const visitCalls = (node: ts.Node) => {
      if (ts.isCallExpression(node) && node.arguments.length > 0) {
        const decl = checker.getResolvedSignature(node)?.declaration;
        if (decl && ts.isFunctionLike(decl) && isTargetFile(relPosix(root, decl.getSourceFile().fileName))) {
          const owner = enclosingNamedFunction(node);
          const consts = owner ? getScopeConsts(owner.node) : moduleConsts;
          for (let i = 0; i < Math.min(node.arguments.length, decl.parameters.length); i++) {
            const param = decl.parameters[i];
            if (ts.isParameter(param)) passedArgs.push({ param, arg: node.arguments[i], consts });
          }
        }
      }
      ts.forEachChild(node, visitCalls);
    };
    visitCalls(sf);
  }
  let paramStrings: ParamStringMap = new Map();
  for (let round = 0; round < 8; round++) {
    const next: ParamStringMap = new Map();
    for (const { param, arg, consts } of passedArgs) {
      const resolved = resolveStaticString(arg, consts, checker, new Set(), paramStrings);
      let entry = next.get(param);
      if (!entry) next.set(param, (entry = { values: [], open: false }));
      if (isUnreadableSqlText(resolved)) entry.open = true;
      if (resolved !== null && !entry.values.includes(resolved)) entry.values.push(resolved);
    }
    const settled = [...next].every(([param, entry]) => {
      const before = paramStrings.get(param);
      return before && before.open === entry.open && before.values.length === entry.values.length;
    });
    paramStrings = next;
    if (settled) break;
  }

  for (const sf of program.getSourceFiles()) {
    const rel = relPosix(root, sf.fileName);
    if (!isTargetFile(rel)) continue;
    const moduleConsts = collectModuleConsts(sf);
    const scopeConstCache = new Map<ts.Node, Map<string, ts.Expression>>();
    const getScopeConsts = (fnNode: ts.Node) => {
      let cached = scopeConstCache.get(fnNode);
      if (!cached) {
        cached = collectScopeConsts(fnNode, moduleConsts);
        scopeConstCache.set(fnNode, cached);
      }
      return cached;
    };

    if (rel === 'workers/mail-backend/src/mailbox-recovery.ts') {
      ts.forEachChild(sf, (stmt) => {
        if (ts.isTypeAliasDeclaration(stmt) && stmt.name.text === 'RestorePorts' && ts.isTypeLiteralNode(stmt.type)) {
          for (const member of stmt.type.members) {
            if (member.name && member.name.getText() === 'release') {
              restorePortsHasRelease = true;
            }
          }
        }
      });
    }

    const addCallSite = (entry: ReturnType<typeof ensureFn>, decl: ts.Node, node: ts.Node, owner: WriteOwner, asCallback = false) => {
      const targetFile = relPosix(root, decl.getSourceFile().fileName);
      if (!isTargetFile(targetFile)) return;
      const targetOwner = enclosingNamedFunction(decl);
      if (!targetOwner) return;
      const targetId = `${targetFile}#${targetOwner.symbol}`;
      if (targetId === `${rel}#${owner.symbol}`) return;
      entry.callees.add(targetId);
      entry.callSites.push({
        targetId,
        callNode: node,
        awaited: isAwaited(node, owner.node) || isPromiseChained(node, owner.node),
        returnsPromise: returnsPromise(node, decl, checker),
        asCallback,
        atomicRegion: enclosingAtomicRegion(node, owner.node),
      });
    };

    const visit = (node: ts.Node) => {
      if (ts.isPropertyAccessExpression(node)) {
        // Reading a getter or assigning to a setter runs its body, like a call.
        const accessor = usedClassAccessor(node, checker);
        if (accessor) {
          const owner = enclosingNamedFunction(node) ?? moduleLevelOwner(node);
          addCallSite(ensureFn(owner.node, rel, owner.symbol, owner.isAsync), accessor, node, owner);
        }
      }
      if (ts.isCallExpression(node)) {
        const owner = enclosingNamedFunction(node) ?? moduleLevelOwner(node);
        const entry = ensureFn(owner.node, rel, owner.symbol, owner.isAsync);
        const consts = getScopeConsts(owner.node);

        const decl = checker.getResolvedSignature(node)?.declaration;
        if (decl && ts.isFunctionLike(decl)) addCallSite(entry, decl, node, owner);
        // `storage.transaction(save)` and `ids.map(save)` run `save`, like an inline callback.
        if (INLINE_CALLBACK_WRAPPERS.has(calledName(node))) {
          for (const arg of node.arguments.flatMap(callbackChoices)) {
            const callback = namedFunction(arg, checker);
            if (callback) addCallSite(entry, callback, arg, owner, true);
          }
        }

        const classified = classifyWriteCall(node, checker, consts, rel, owner.node, paramStrings);
        if (classified) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          const atomicRegion = atomicRegionFor(
            enclosingAtomicRegion(node, owner.node) ?? transactionObjectRegion(node, checker),
            [classified.store],
          );
          const awaited = isAwaited(node, owner.node) || isPromiseChained(node, owner.node);
          const site: WriteSite = {
            file: rel,
            line,
            symbol: owner.symbol,
            store: classified.store,
            operation: classified.operation,
            atomicRegion,
            awaited,
          };
          entry.writes.push({ site, callNode: node });
          allWrites.push(site);

          if (
            classified.store === 'sweeper_rpc' &&
            classified.operation === 'sweeper.release' &&
            (rel === 'workers/mail-backend/src/mailbox-index.ts' ||
              rel === 'workers/mail-backend/src/mailbox-recovery.ts' ||
              rel === 'workers/mail-backend/src/journal-backup.ts') &&
            owner.symbol !== 'MailboxIndex.releaseDraft' &&
            owner.symbol !== 'MailboxIndex.releaseUpload'
          ) {
            entry.hasBannedPostCommitRelease = true;
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  const transitiveStores = new Map<string, Set<StoreKind>>();
  const getStores = (id: string, stack = new Set<string>()): Set<StoreKind> => {
    const cached = transitiveStores.get(id);
    if (cached) return cached;
    if (stack.has(id)) return new Set();
    stack.add(id);
    const entry = fnMap.get(id);
    const out = new Set<StoreKind>();
    if (entry) {
      for (const w of entry.writes) out.add(w.site.store);
      for (const callee of entry.callees) {
        for (const s of getStores(callee, stack)) out.add(s);
      }
    }
    stack.delete(id);
    transitiveStores.set(id, out);
    return out;
  };

  /** False for a helper that only prepares D1 statements for its caller to run. */
  const executesWrite = (id: string, stack = new Set<string>()): boolean => {
    const entry = fnMap.get(id);
    if (!entry || stack.has(id)) return false;
    stack.add(id);
    return entry.writes.some((w) => !w.site.operation.startsWith('d1.prepare(')) || [...entry.callees].some((c) => executesWrite(c, stack));
  };

  const invokedOutsideTx = new Set<string>();
  const invokedInsideTx = new Set<string>();
  for (const [, entry] of fnMap) {
    for (const cs of entry.callSites) {
      if (cs.atomicRegion) invokedInsideTx.add(cs.targetId);
      else invokedOutsideTx.add(cs.targetId);
    }
  }

  const functions: FunctionWriteSummary[] = [];
  for (const [id, entry] of fnMap) {
    const writingCallSites = entry.callSites.filter((cs) => getStores(cs.targetId).size > 0);
    const hasAwaitedWritingCall = writingCallSites.some((cs) => cs.awaited);
    const hasPromiseChain =
      entry.writes.some((w) => isPromiseChained(w.callNode, entry.node)) ||
      writingCallSites.some((cs) => isPromiseChained(cs.callNode, entry.node));
    // A helper call that returns a promise, or that starts an R2, D1, S3, queue or RPC write, is a step even when it is
    // returned, kept in a variable or dropped, and not awaited where it is called.
    const startsWork = writingCallSites.some(
      (cs) =>
        executesWrite(cs.targetId) &&
        (cs.returnsPromise || [...getStores(cs.targetId)].some((s) => ASYNC_STORES.has(s) && !TRANSACTION_STORES.has(s))),
    );
    const asyncBody = entry.isAsync || hasPromiseChain;
    const asyncControlFlow =
      asyncBody || startsWork || [...entry.writes, ...writingCallSites].some((s) => isInAsyncCallback(s.callNode, entry.node));
    // In a function that is not async, or that awaits no writing helper, the order of helper calls is less certain. There a
    // helper call and another step count only when they are different calls in one running function, and neither is a
    // callback of the other or only prepares a statement. Two direct writes always count.
    const directFlow = asyncBody && (entry.writes.length > 0 || hasAwaitedWritingCall);
    const areSeparate = (a: Step, b: Step): boolean =>
      directFlow ||
      (a.direct && b.direct) ||
      (a.node !== b.node &&
        runningFunction(a.node, entry.node) === runningFunction(b.node, entry.node) &&
        !isInCallbackOf(a.node, b.node) &&
        !isInCallbackOf(b.node, a.node));
    // `p.then(onOk, onError)` runs only one of the two.
    const areThenBranches = (a: Step, b: Step): boolean =>
      a.asCallback && b.asCallback && a.node !== b.node && a.node.parent === b.node.parent && ts.isCallExpression(a.node.parent) && calledName(a.node.parent) === 'then';
    // Include functions with direct durable writes, OR async/promise-chained functions combining >= 2 writing steps or looping a write.
    type Step = {
      key: string;
      node: ts.Node;
      awaited: boolean;
      promiseChained: boolean;
      asyncStore: boolean;
      inLoop: boolean;
      storeOnlyPrepare: boolean;
      buildsStatement?: boolean;
      direct: boolean;
      asCallback: boolean;
    };
    const steps: Step[] = [];
    const seenRegions = new Set<string>();
    for (const w of entry.writes) {
      if (w.site.atomicRegion) {
        if (seenRegions.has(w.site.atomicRegion)) continue;
        seenRegions.add(w.site.atomicRegion);
        steps.push({
          direct: true,
          asCallback: false,
          key: w.site.atomicRegion,
          node: w.callNode,
          awaited: w.site.awaited,
          promiseChained: isPromiseChained(w.callNode, entry.node),
          asyncStore: ASYNC_STORES.has(w.site.store),
          inLoop: isInsideLoop(w.callNode, entry.node),
          storeOnlyPrepare: false,
        });
      } else {
        steps.push({
          direct: true,
          asCallback: false,
          key: `direct@${w.site.line}:${w.callNode.getStart()}:${w.site.operation}`,
          node: w.callNode,
          awaited: w.site.awaited,
          promiseChained: isPromiseChained(w.callNode, entry.node),
          asyncStore: ASYNC_STORES.has(w.site.store),
          inLoop: isInsideLoop(w.callNode, entry.node),
          storeOnlyPrepare: w.site.operation.startsWith('d1.prepare('),
        });
      }
    }
    if (asyncControlFlow) {
      for (const cs of writingCallSites) {
        const targetAsyncStore = [...getStores(cs.targetId)].some((s) => ASYNC_STORES.has(s));
        const atomicRegion = atomicRegionFor(cs.atomicRegion, getStores(cs.targetId));
        if (atomicRegion) {
          if (seenRegions.has(atomicRegion)) continue;
          seenRegions.add(atomicRegion);
          steps.push({
            direct: false,
            asCallback: cs.asCallback,
            key: atomicRegion,
            node: cs.callNode,
            awaited: cs.awaited || cs.returnsPromise,
            promiseChained: isPromiseChained(cs.callNode, entry.node),
            asyncStore: targetAsyncStore,
            inLoop: isInsideLoop(cs.callNode, entry.node),
            storeOnlyPrepare: false,
          });
        } else {
          steps.push({
            direct: false,
            asCallback: cs.asCallback,
            key: `call@${cs.callNode.getStart()}:${cs.targetId}`,
            node: cs.callNode,
            awaited: cs.awaited || cs.returnsPromise,
            promiseChained: isPromiseChained(cs.callNode, entry.node),
            asyncStore: targetAsyncStore,
            inLoop: isInsideLoop(cs.callNode, entry.node),
            storeOnlyPrepare: false,
            buildsStatement: !executesWrite(cs.targetId),
          });
        }
      }
    }

    const effectiveSteps = steps.filter((s) => !s.storeOnlyPrepare && !(s.buildsStatement && !directFlow));
    const isStatementBuilderOnly =
      entry.writes.length > 0 &&
      entry.writes.every((w) => w.site.operation.startsWith('d1.prepare(')) &&
      writingCallSites.length === 0;

    const hasAsyncExternalStep = effectiveSteps.some((s) => s.awaited || s.promiseChained || s.asyncStore);
    const hasAwaitedLoopWrite =
      (asyncControlFlow || hasAsyncExternalStep) &&
      effectiveSteps.some(
        (s) =>
          ((s.awaited || s.promiseChained || s.asyncStore) && (directFlow || s.direct ? s.inLoop : isInsideLoop(s.node, runningFunction(s.node, entry.node)))) ||
          isInLoopWithAwait(s.node, s.direct ? entry.node : runningFunction(s.node, entry.node)),
      );

    if (
      entry.writes.length === 0 &&
      !(asyncControlFlow && (hasAwaitedWritingCall || startsWork) && (effectiveSteps.length >= 2 || hasAwaitedLoopWrite))
    ) {
      continue;
    }

    let hasSequentialPair = false;
    for (let i = 0; i < effectiveSteps.length && !hasSequentialPair; i++) {
      for (let j = i + 1; j < effectiveSteps.length; j++) {
        if (
          !areMutuallyExclusive(effectiveSteps[i].node, effectiveSteps[j].node, entry.node) &&
          !areThenBranches(effectiveSteps[i], effectiveSteps[j]) &&
          areSeparate(effectiveSteps[i], effectiveSteps[j]) &&
          (effectiveSteps[i].awaited ||
            effectiveSteps[j].awaited ||
            effectiveSteps[i].promiseChained ||
            effectiveSteps[j].promiseChained ||
            effectiveSteps[i].asyncStore ||
            effectiveSteps[j].asyncStore ||
            (asyncBody ? awaitBetween : suspendsBetween)(effectiveSteps[i].node, effectiveSteps[j].node, entry.node))
        ) {
          hasSequentialPair = true;
          break;
        }
      }
    }

    const isPureTxSubHelper =
      !asyncControlFlow &&
      entry.writes.every((w) => w.site.store === 'do_sql') &&
      invokedInsideTx.has(id) &&
      !invokedOutsideTx.has(id);

    const reasons: string[] = [];
    if ((asyncControlFlow || hasAsyncExternalStep) && hasSequentialPair) {
      reasons.push(
        hasPromiseChain && !entry.isAsync
          ? `${effectiveSteps.length} sequential durable write steps across promise chain`
          : `${effectiveSteps.length} sequential durable write steps across await`,
      );
    }
    if (hasAwaitedLoopWrite) {
      reasons.push('awaited durable write inside loop');
    }

    const multiStep =
      (asyncControlFlow || hasAsyncExternalStep) &&
      (hasSequentialPair || hasAwaitedLoopWrite) &&
      !isPureTxSubHelper &&
      !isStatementBuilderOnly;

    if (entry.writes.length === 0 && !hasAwaitedWritingCall && !multiStep) continue;

    const stores = new Set<StoreKind>(entry.writes.map((w) => w.site.store));
    if (asyncBody || multiStep) {
      for (const cs of writingCallSites) {
        for (const s of getStores(cs.targetId)) stores.add(s);
      }
    }

    functions.push({
      id,
      file: entry.file,
      line: entry.line,
      symbol: entry.symbol,
      isAsync: entry.isAsync,
      stores: [...stores].sort(),
      writes: entry.writes.map((w) => w.site),
      multiStep,
      reasons,
      hasBannedPostCommitRelease: entry.hasBannedPostCommitRelease,
    });
  }

  functions.sort((a, b) => a.id.localeCompare(b.id));
  allWrites.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  return { functions, allWrites, restorePortsHasRelease };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
  const result = analyzeDurableWrites(root);
  console.log(`Total durable write call sites: ${result.allWrites.length}`);
  console.log(`Total durable write functions: ${result.functions.length}`);
  console.log(`Multi-step async functions: ${result.functions.filter((f) => f.multiStep).length}`);
  console.log(`RestorePorts has release: ${result.restorePortsHasRelease}`);
  console.log(`Banned post-commit releases: ${result.functions.filter((f) => f.hasBannedPostCommitRelease).map((f) => f.id).join(', ') || 'none'}`);
  for (const fn of result.functions) {
    const tag = fn.multiStep ? 'MULTI ' : 'SINGLE';
    console.log(`${tag} | ${fn.id} (L${fn.line}) | [${fn.stores.join(',')}] | direct=${fn.writes.length} | ${fn.reasons.join('; ')}`);
  }
}
