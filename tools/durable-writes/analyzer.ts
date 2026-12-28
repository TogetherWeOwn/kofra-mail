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
const HTTP_WRITE = /^(PUT|POST|DELETE)$/i;
const DO_KV_METHODS = new Set(['put', 'delete', 'deleteAll']);
const DO_ALARM_METHODS = new Set(['setAlarm', 'deleteAlarm']);
const DO_SYNC_KV_METHODS = new Set(['put', 'delete']);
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

/** Stands for a part of the text that we cannot read. */
const UNREADABLE = ' ? ';
const MAX_TEXTS = 100;

/** `null` is a text that we cannot read. */
type Texts = ReadonlyArray<string | null>;
/** Every text that the callers pass to a parameter. */
type PassedTexts = Map<ts.ParameterDeclaration, Texts>;
type Seen = ReadonlySet<ts.Node | string>;

/** Keeps every different text. Above the limit the rest counts as unreadable. */
function mergeTexts(texts: Texts): Texts {
  const all = [...new Set(texts)];
  return all.length > MAX_TEXTS ? [...all.filter((t) => t !== null).slice(0, MAX_TEXTS), null] : all;
}

/** Every text that one of `before` followed by one of `after` can make. */
function joinTexts(before: Texts, after: Texts): Texts {
  return mergeTexts(before.flatMap((b) => after.map((a) => (b === null && a === null ? null : (b ?? UNREADABLE) + (a ?? UNREADABLE)))));
}

/** The one text that stands for all possible ones: a write if any is one, unreadable if any is, else a read. */
function pickSqlText(texts: Texts): string | null {
  return texts.find(isMutatingSqlText) ?? (texts.some(isUnreadableSqlText) ? null : (texts[0] ?? null));
}

function declarationOf(name: ts.Node, checker: ts.TypeChecker): ts.Declaration | undefined {
  let symbol = checker.getSymbolAtLocation(name);
  if (symbol?.valueDeclaration && ts.isShorthandPropertyAssignment(symbol.valueDeclaration)) {
    symbol = checker.getShorthandAssignmentValueSymbol(symbol.valueDeclaration);
  }
  if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  return symbol?.valueDeclaration;
}

const isAssignment = (kind: ts.SyntaxKind) => kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;

/** `value: null` is an assignment that we cannot read, such as destructuring. `appends` is `+=`. */
type Reassignment = { value: ts.Expression | null; appends: boolean };
const reassignments = new WeakMap<ts.Declaration, Reassignment[]>();

/** What a variable, parameter or property is set to after its declaration. */
function reassignedValues(decl: ts.Declaration, checker: ts.TypeChecker): Reassignment[] {
  const cached = reassignments.get(decl);
  if (cached) return cached;
  const found: Reassignment[] = [];
  const name = ts.getNameOfDeclaration(decl)?.getText();
  // The `[query]` or `{ sql: query }` side of a destructuring assignment. A property key alone is not a target.
  const isTarget = (n: ts.Node): boolean => {
    const target = ts.isExpression(n) ? unwrapExpression(n) : n;
    if (ts.isArrayLiteralExpression(target)) return target.elements.some(isTarget);
    if (ts.isObjectLiteralExpression(target)) return target.properties.some(isTarget);
    if (ts.isPropertyAssignment(target)) return isTarget(target.initializer);
    if (ts.isShorthandPropertyAssignment(target)) {
      return target.name.text === name && checker.getShorthandAssignmentValueSymbol(target)?.valueDeclaration === decl;
    }
    if (ts.isSpreadElement(target) || ts.isSpreadAssignment(target)) return isTarget(target.expression);
    if (ts.isBinaryExpression(target) && target.operatorToken.kind === ts.SyntaxKind.EqualsToken) return isTarget(target.left);
    const id = ts.isPropertyAccessExpression(target) ? target.name : target;
    return ts.isIdentifier(id) && id.text === name && checker.getSymbolAtLocation(id)?.valueDeclaration === decl;
  };
  const visit = (n: ts.Node): void => {
    if (ts.isBinaryExpression(n) && isAssignment(n.operatorToken.kind)) {
      const target = unwrapExpression(n.left);
      if (isTarget(target)) {
        const whole = ts.isIdentifier(target) || ts.isPropertyAccessExpression(target);
        found.push({ value: whole ? n.right : null, appends: n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken });
      }
    } else if ((ts.isForOfStatement(n) || ts.isForInStatement(n)) && isTarget(n.initializer)) {
      found.push({ value: null, appends: false });
    }
    ts.forEachChild(n, visit);
  };
  visit(decl.getSourceFile());
  reassignments.set(decl, found);
  return found;
}

/** Every expression that a variable or property can stand for. `null` is one that we cannot read. */
function possibleValues(decl: ts.Declaration | undefined, checker: ts.TypeChecker): Array<ts.Expression | null> {
  if (!decl || !(ts.isVariableDeclaration(decl) || ts.isPropertyAssignment(decl) || ts.isPropertyDeclaration(decl))) return [null];
  const later = reassignedValues(decl, checker).map((r) => (r.appends ? null : r.value));
  // `let statement; if (f) statement = one; else statement = two;` has no first value.
  return decl.initializer || later.length === 0 ? [decl.initializer ?? null, ...later] : later;
}

/** Every expression that `object[key]` can stand for. */
function possibleProperties(object: ts.Expression, key: string, checker: ts.TypeChecker, seen: Seen): Array<ts.Expression | null> {
  const expr = unwrapExpression(object);
  if (seen.has(expr)) return [];
  const next = new Set(seen).add(expr);
  if (ts.isObjectLiteralExpression(expr)) {
    const last = expr.properties.findLast((p) => !p.name || ts.isComputedPropertyName(p.name) || p.name.getText().replace(/^['"]|['"]$/g, '') === key);
    if (last && ts.isPropertyAssignment(last) && !ts.isComputedPropertyName(last.name)) return possibleValues(last, checker);
    return [last && ts.isShorthandPropertyAssignment(last) ? last.name : null];
  }
  if (ts.isIdentifier(expr)) return possibleValues(declarationOf(expr, checker), checker).flatMap((v) => (v ? possibleProperties(v, key, checker, next) : [null]));
  if (ts.isPropertyAccessExpression(expr)) {
    return possibleProperties(expr.expression, expr.name.text, checker, next).flatMap((v) => (v ? possibleProperties(v, key, checker, next) : [null]));
  }
  return [null];
}

/** Every text an expression can have. A caller, branch or assignment that we cannot read adds `null`. It is never dropped. */
function possibleTexts(expression: ts.Expression, checker: ts.TypeChecker, passed?: PassedTexts, seen: Seen = new Set()): Texts {
  const expr = unwrapExpression(expression);
  const read = (e: ts.Expression | null | undefined, scope = seen): Texts => (e ? possibleTexts(e, checker, passed, scope) : [null]);
  if (ts.isStringLiteralLike(expr)) return [expr.text];
  if (ts.isTemplateExpression(expr)) {
    return expr.templateSpans.reduce<Texts>((text, span) => joinTexts(joinTexts(text, read(span.expression)), [span.literal.text]), [expr.head.text]);
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) return joinTexts(read(expr.left), read(expr.right));
  if (ts.isConditionalExpression(expr)) return mergeTexts([...read(expr.whenTrue), ...read(expr.whenFalse)]);
  if (ts.isIdentifier(expr)) {
    const decl = declarationOf(expr, checker);
    if (decl && (ts.isParameter(decl) || ts.isVariableDeclaration(decl))) {
      // Stands for the earlier text of a variable inside its own new value: `query = query + ' LIMIT 1'`.
      const earlier = `\0${decl.getStart()}\0`;
      if (seen.has(earlier)) return [earlier];
      if (seen.has(decl)) return [null];
      const next = new Set(seen).add(decl);
      const assigned = reassignedValues(decl, checker);
      const hasNoFirst = ts.isVariableDeclaration(decl) && !decl.initializer && ts.isVariableStatement(decl.parent.parent) && assigned.length > 0;
      const first = ts.isParameter(decl) ? (passed?.get(decl) ?? [null]) : hasNoFirst ? [] : read(decl.initializer, next);
      if (assigned.length > 0) {
        const starts = [...first];
        const wraps: string[] = [];
        const appended: string[] = [];
        for (const { value, appends } of assigned) {
          for (const text of read(value, new Set(next).add(earlier))) {
            if (appends) appended.push((text ?? UNREADABLE).replaceAll(earlier, ''));
            else if (text?.startsWith(earlier)) appended.push(text.slice(earlier.length).replaceAll(earlier, ''));
            else if (text?.includes(earlier)) wraps.push(text);
            else starts.push(text);
          }
        }
        const wrapped = wraps.flatMap((text) => starts.map((start) => text.replaceAll(earlier, () => start ?? UNREADABLE)));
        // An empty text gets its verb from any one of the parts that are added to it.
        const verbs = starts.some((text) => text?.trim() === '') ? appended.filter((text) => STARTS_WITH_WRITE.test(text)) : [];
        return mergeTexts([...joinTexts([...starts, ...wrapped], [appended.join('')]), ...verbs]);
      }
      const type = checker.getTypeAtLocation(expr);
      return first.includes(null) && type.isStringLiteral() ? [type.value] : first;
    }
  }
  const type = checker.getTypeAtLocation(expr);
  if (type.isStringLiteral()) return [type.value];
  if (seen.has(expr)) return [null];
  const next = new Set(seen).add(expr);
  const readAll = (values: Array<ts.Expression | null>) => mergeTexts(values.flatMap((v) => read(v, next)));
  if (ts.isPropertyAccessExpression(expr)) {
    const decl = declarationOf(expr.name, checker);
    const isTyped = !decl || ts.isPropertySignature(decl); // `const queries: Queries = { purge: '...' }`
    return readAll(isTyped ? possibleProperties(expr.expression, expr.name.text, checker, new Set()) : possibleValues(decl, checker));
  }
  if (ts.isElementAccessExpression(expr)) {
    return mergeTexts(read(expr.argumentExpression).flatMap((key) => (key === null ? [null] : readAll(possibleProperties(expr.expression, key, checker, new Set())))));
  }
  return [null];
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

/** Every SQL argument of the statements that a function returns. */
function returnedPrepareArgs(fn: ts.Expression, checker: ts.TypeChecker, seen: Seen): Array<ts.Expression | null> {
  const callback = unwrapExpression(fn);
  if (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback)) return [null];
  if (!ts.isBlock(callback.body)) return prepareSqlArgs(callback.body, checker, seen);
  const found: Array<ts.Expression | null> = [];
  const walk = (n: ts.Node): void => {
    if (ts.isFunctionLike(n)) return;
    if (ts.isReturnStatement(n)) found.push(...(n.expression ? prepareSqlArgs(n.expression, checker, seen) : [null]));
    ts.forEachChild(n, walk);
  };
  walk(callback.body);
  return found;
}

/** Every SQL argument of the statements in an array. */
function listedPrepareArgs(list: ts.Expression, checker: ts.TypeChecker, seen: Seen): Array<ts.Expression | null> {
  const expr = unwrapExpression(list);
  if (seen.has(expr)) return [];
  const next = new Set(seen).add(expr);
  if (ts.isIdentifier(expr)) {
    return possibleValues(declarationOf(expr, checker), checker).flatMap((v) => (v ? listedPrepareArgs(v, checker, next) : [null]));
  }
  if (ts.isArrayLiteralExpression(expr)) {
    return expr.elements.flatMap((e) => (ts.isSpreadElement(e) ? listedPrepareArgs(e.expression, checker, next) : prepareSqlArgs(e, checker, next)));
  }
  if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression)) {
    const method = expr.expression.name.text;
    const rest = () => listedPrepareArgs((expr.expression as ts.PropertyAccessExpression).expression, checker, next);
    if ((method === 'map' || method === 'flatMap') && expr.arguments.length >= 1) return returnedPrepareArgs(expr.arguments[0], checker, next);
    if (method === 'filter' || method === 'slice') return rest();
    if (method === 'concat') return [...rest(), ...expr.arguments.flatMap((e) => listedPrepareArgs(e, checker, next))];
  }
  return [null];
}

/** The SQL argument of every `prepare(...)` that a statement can come from. `null` is one that we cannot find. */
function prepareSqlArgs(statement: ts.Expression, checker: ts.TypeChecker, seen: Seen = new Set()): Array<ts.Expression | null> {
  const expr = unwrapExpression(statement);
  if (seen.has(expr)) return [];
  const next = new Set(seen).add(expr);
  if (ts.isConditionalExpression(expr)) return [expr.whenTrue, expr.whenFalse].flatMap((e) => prepareSqlArgs(e, checker, next));
  if (ts.isIdentifier(expr)) {
    const decl = declarationOf(expr, checker);
    if (decl && ts.isVariableDeclaration(decl) && ts.isForOfStatement(decl.parent.parent)) return listedPrepareArgs(decl.parent.parent.expression, checker, next);
    if (decl && ts.isParameter(decl)) {
      const call = decl.parent.parent;
      const eachItem = ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && ['map', 'forEach', 'flatMap'].includes(calledName(call));
      return eachItem ? listedPrepareArgs((call.expression as ts.PropertyAccessExpression).expression, checker, next) : [null];
    }
    return possibleValues(decl, checker).flatMap((v) => (v ? prepareSqlArgs(v, checker, next) : [null]));
  }
  if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression)) {
    if (expr.expression.name.text === 'prepare' && expr.arguments.length >= 1) return [expr.arguments[0]];
    return prepareSqlArgs(expr.expression.expression, checker, next);
  }
  return [null];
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

/** The second node is in a callback that the first call receives, so the called helper decides when it runs. A transaction runs it once. */
function isInCallbackOf(call: ts.Node, node: ts.Node): boolean {
  if (!ts.isCallExpression(call) || ATOMIC_WRAPPER_NAMES.has(calledName(call))) return false;
  for (let cur = node; cur.parent; cur = cur.parent) {
    if (cur.parent === call) return (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) && call.expression !== cur;
  }
  return false;
}

/** The transaction or batch call around a node. */
function enclosingAtomicRegion(node: ts.Node, boundary: ts.Node): ts.CallExpression | null {
  for (let cur: ts.Node | undefined = node.parent; cur && cur !== boundary; cur = cur.parent) {
    if (ts.isCallExpression(cur) && (ATOMIC_WRAPPER_NAMES.has(calledName(cur)) || calledName(cur) === 'batch')) return cur;
  }
  return null;
}

const regionKey = (region: ts.CallExpression | null) => region && `${calledName(region)}@${region.getStart()}`;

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

/** `x.size` runs the getter, `x.size = 1` the setter and `x.size += 1` both. */
function usedClassAccessors(node: ts.PropertyAccessExpression, checker: ts.TypeChecker): ts.AccessorDeclaration[] {
  const accessors = checker.getSymbolAtLocation(node.name)?.declarations?.filter(ts.isAccessor) ?? [];
  const operator = ts.isBinaryExpression(node.parent) && node.parent.left === node ? node.parent.operatorToken.kind : ts.SyntaxKind.Unknown;
  const sets = isAssignment(operator);
  return accessors.filter((a) => ts.isClassLike(a.parent) && (ts.isSetAccessor(a) ? sets : operator !== ts.SyntaxKind.EqualsToken));
}

/** The function that a name refers to, also through `const save = saveOne` or `{ save: saveOne }`. */
function namedFunction(arg: ts.Expression, checker: ts.TypeChecker, seen = new Set<ts.Node>()): ts.SignatureDeclaration | null {
  const name = unwrapExpression(arg);
  if (ts.isConditionalExpression(name)) return namedFunction(name.whenTrue, checker, seen) ?? namedFunction(name.whenFalse, checker, seen);
  if (!ts.isIdentifier(name) && !ts.isPropertyAccessExpression(name)) return null;
  const decl = declarationOf(ts.isIdentifier(name) ? name : name.name, checker);
  if (!decl || seen.has(decl)) return null;
  seen.add(decl);
  if (ts.isFunctionDeclaration(decl) || ts.isMethodDeclaration(decl)) {
    // An overload has no body. An abstract method has none anywhere.
    const all = decl.name ? (checker.getSymbolAtLocation(decl.name)?.declarations ?? []) : [decl];
    return all.find((d): d is typeof decl => (ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d)) && !!d.body) ?? null;
  }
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

/** A point where a function stops for other work: an `await`, a `yield` or a pass of `for await`. Synchronous writes commit together only until then. */
type Pause = { at: number; fn: ts.Node };

function pausesIn(boundary: ts.Node): Pause[] {
  const found: Pause[] = [];
  const visit = (n: ts.Node, fn: ts.Node): void => {
    if (ts.isAwaitExpression(n) || ts.isYieldExpression(n)) found.push({ at: n.end, fn });
    if (ts.isForOfStatement(n) && n.awaitModifier) found.push({ at: n.expression.end, fn }, { at: n.end, fn });
    ts.forEachChild(n, (child) => visit(child, ts.isFunctionLike(n) ? n : fn));
  };
  visit(boundary, boundary);
  return found;
}

const contains = (outer: ts.Node, inner: ts.Node): boolean => outer.pos <= inner.pos && inner.end <= outer.end;

/** A call runs after its arguments, so at its end. A setter runs after the value that it receives. */
function runsAt(node: ts.Node): number {
  return ts.isBinaryExpression(node.parent) && node.parent.left === node ? node.parent.end + 0.5 : node.end;
}

/** Where a node runs in `scope`. The body of a local function runs where the function is used, not where it is written. */
function runSites(node: ts.Node, scope: ts.Node, checker: ts.TypeChecker, seen = new Set<ts.Node>()): ts.Node[] {
  for (let fn = node.parent; fn && fn !== scope && contains(scope, fn); fn = fn.parent) {
    const holder = ts.isFunctionDeclaration(fn) ? fn : ts.isFunctionLike(fn) && ts.isVariableDeclaration(fn.parent) ? fn.parent : null;
    if (!holder || seen.has(holder)) continue;
    seen.add(holder);
    const uses: ts.Node[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isIdentifier(n) && n !== holder.name && !contains(holder, n) && declarationOf(n, checker) === holder) {
        uses.push(ts.isCallExpression(n.parent) && n.parent.expression === n ? n.parent : n);
      }
      ts.forEachChild(n, visit);
    };
    visit(scope);
    return uses.flatMap((use) => runSites(use, scope, checker, seen));
  }
  return [node];
}

/** A pause can fall between two writes, in the order in which they run. A pause in a function that holds neither does not count. */
function pauseBetween(a: ts.Node, b: ts.Node, pauses: Pause[], checker: ts.TypeChecker): boolean {
  return pauses.some(({ at, fn }) => {
    const [holdsA, holdsB] = [contains(fn, a), contains(fn, b)];
    // One write runs after a pause in its own function. The other one is outside, so it does not wait.
    if (holdsA !== holdsB) return at < runsAt(holdsA ? a : b);
    if (!holdsA) return false;
    return runSites(a, fn, checker).some((x) =>
      runSites(b, fn, checker).some((y) => at >= Math.min(runsAt(x), runsAt(y)) && at < Math.max(runsAt(x), runsAt(y))),
    );
  });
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

/** Runs once per pass of a loop that also awaits, so each pass commits on its own. */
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
      if (name === 'map' || name === 'forEach' || name === 'flatMap') found ||= suspends;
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

/** `resumeMultipartUpload` only returns a handle, so the calls on it are the writes. A handle that other code receives counts as one. */
function usesUploadHere(call: ts.CallExpression, boundary: ts.Node, checker: ts.TypeChecker): boolean {
  const { parent } = call;
  if (ts.isPropertyAccessExpression(parent)) return true;
  if (!ts.isVariableDeclaration(parent)) return false;
  const uses = (n: ts.Node): boolean =>
    (ts.isPropertyAccessExpression(n) && R2_MULTIPART_METHODS.has(n.name.text) && declarationOf(n.expression, checker) === parent) || (ts.forEachChild(n, uses) ?? false);
  return uses(boundary);
}

function classifyWriteCall(
  call: ts.CallExpression,
  checker: ts.TypeChecker,
  relFile: string,
  boundary: ts.Node,
  passed: PassedTexts,
): { store: StoreKind; operation: string } | null {
  const expr = call.expression;

  if (ts.isIdentifier(expr)) {
    const name = expr.text;
    if (name === 'deleteS3Object') return { store: 's3', operation: 'deleteS3Object' };
    if (name === 's3Request' && call.arguments.length >= 2) {
      const methods = possibleTexts(call.arguments[1], checker);
      const write = methods.find((m) => m && HTTP_WRITE.test(m));
      if (write) return { store: 's3', operation: `s3Request(${write.toUpperCase()})` };
      if (methods.includes(null)) return { store: 's3', operation: 's3Request(dynamic)' };
    }
    if (relFile === 'packages/link-storage/src/s3.ts') {
      if (name === 'fetcher') return { store: 's3', operation: 's3Request.fetcher' };
      if (name === 'send' && call.arguments.length >= 1) {
        if (possibleTexts(call.arguments[0], checker).includes('DELETE')) return { store: 's3', operation: 'deleteS3Object(DELETE)' };
      }
    }
    if (relFile === 'packages/link-storage/src/check.ts') {
      if (name === 'call' && call.arguments.length >= 2) {
        const write = possibleTexts(call.arguments[1], checker).find((m) => m && HTTP_WRITE.test(m));
        if (write) return { store: 's3', operation: `s3.check(${write.toUpperCase()})` };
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
  const sqlOf = (args: ReadonlyArray<ts.Expression | null>) => pickSqlText(args.flatMap((arg) => (arg ? possibleTexts(arg, checker, passed) : [null])));

  // 1. DO SQLite: SqlStorage.exec(...)
  if (method === 'exec' && typeNameIncludes(checker, recvType, ['SqlStorage'])) {
    const sqlText = sqlOf(call.arguments.slice(0, 1));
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
  if ((R2_WRITE_METHODS.has(method) || (method === 'resumeMultipartUpload' && !usesUploadHere(call, boundary, checker))) && (typeNameIncludes(checker, recvType, ['R2Bucket', 'Bucket']) || hasPropertyNames(recvType, ['put', 'get']))) {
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
    const sqlText = sqlOf(call.arguments.slice(0, 1));
    if (isUnreadableSqlText(sqlText) || isMutatingSqlText(sqlText)) {
      const verb = isMutatingSqlText(sqlText) ? sqlText!.trim().split(/\s+/, 2).join(' ').slice(0, 48) : 'dynamic';
      return { store: 'd1', operation: `d1.exec(${verb})` };
    }
    return null;
  }
  if (method === 'run' || method === 'all' || method === 'first' || method === 'raw') {
    const sqlArgs = prepareSqlArgs(receiver, checker);
    const isPreparedStmt =
      typeNameIncludes(checker, recvType, ['D1PreparedStatement', 'LinkStatement']) ||
      hasPropertyNames(recvType, ['run', 'bind']) ||
      sqlArgs.some((arg) => arg !== null);
    if (isPreparedStmt) {
      const sqlText = sqlOf(sqlArgs);
      if (isMutatingSqlText(sqlText)) {
        const verb = sqlText!.trim().split(/\s+/, 2).join(' ').slice(0, 48);
        return { store: 'd1', operation: `d1.${method}(${verb})` };
      }
      // SQL we cannot read counts as a write.
      if (isUnreadableSqlText(sqlText)) {
        return { store: 'd1', operation: `d1.${method}(dynamic)` };
      }
      return null;
    }
  }
  if (method === 'prepare' && (typeNameIncludes(checker, recvType, ['D1Database', 'LinkDatabase', 'D1DatabaseSession']) || hasPropertyNames(recvType, ['prepare']))) {
    // `prepare(...).bind(...).run()` is counted at `run`. As an argument, as in `save(db.prepare(...))`, it is not run here.
    let cur: ts.Node = call;
    while ((ts.isPropertyAccessExpression(cur.parent) || ts.isCallExpression(cur.parent)) && cur.parent.expression === cur) {
      cur = cur.parent;
      if (ts.isPropertyAccessExpression(cur) && ['run', 'all', 'first', 'raw'].includes(cur.name.text)) return null;
    }
    if (isInsideBatchCall(call, boundary)) return null;
    const sqlText = sqlOf(call.arguments.slice(0, 1));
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

const isAlias = (node: ts.Node) =>
  ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node) || ts.isShorthandPropertyAssignment(node);

/** The function behind a member of a class or object, also for `{ save }` and `{ save: saveOne }`. */
function memberFunction(node: ts.Node, checker: ts.TypeChecker): ts.SignatureDeclaration | null {
  if (ts.isMethodDeclaration(node)) return node.body ? node : null;
  if (ts.isShorthandPropertyAssignment(node)) return namedFunction(node.name, checker);
  if (!(ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node)) || !node.initializer) return null;
  const value = unwrapExpression(node.initializer);
  return ts.isArrowFunction(value) || ts.isFunctionExpression(value) ? value : namedFunction(value, checker);
}

/** Collects every text that the target files pass to each parameter, so that helpers like internal-handoff.ts#takePages resolve their SQL. */
function collectPassedTexts(files: ts.SourceFile[], checker: ts.TypeChecker): PassedTexts {
  const members = new Map<string, Array<{ fn: ts.SignatureDeclaration; owner: ts.Type }>>();
  const passedArgs: Array<{ param: ts.ParameterDeclaration; arg: ts.Expression | null }> = [];
  const pass = (fn: ts.SignatureDeclaration, args: ReadonlyArray<ts.Expression> | null) => {
    const spread = args?.findIndex(ts.isSpreadElement) ?? -1;
    const params = fn.parameters.filter((p): p is ts.ParameterDeclaration => ts.isParameter(p) && p.name.getText() !== 'this');
    params.forEach((param, i) => {
      const arg = args?.[i];
      if (!args || param.dotDotDotToken || (spread >= 0 && i >= spread)) passedArgs.push({ param, arg: null });
      else if (arg && arg.getText() !== 'undefined') passedArgs.push({ param, arg });
      else if (param.initializer) passedArgs.push({ param, arg: param.initializer });
    });
  };
  const visit = (node: ts.Node, step: (n: ts.Node) => void): void => {
    step(node);
    ts.forEachChild(node, (child) => visit(child, step));
  };
  for (const file of files) {
    visit(file, (node) => {
      const fn = memberFunction(node, checker);
      const name = (node as ts.NamedDeclaration).name?.getText();
      if (fn && name) members.set(name, [...(members.get(name) ?? []), { fn, owner: checker.getTypeAtLocation(node.parent) }]);
    });
  }
  for (const file of files) {
    visit(file, (node) => {
      if (ts.isCallExpression(node)) {
        const decl = checker.getResolvedSignature(node)?.declaration;
        if (!decl || !ts.isFunctionLike(decl) || !files.includes(decl.getSourceFile())) return;
        const fn = 'body' in decl && decl.body ? decl : namedFunction(node.expression, checker);
        if (fn) pass(fn, node.arguments);
        if ((fn && !ts.isClassLike(fn.parent)) || !ts.isPropertyAccessExpression(node.expression)) return;
        // Through an interface or a base class, the member of any class or object that fits it can run.
        const type = checker.getTypeAtLocation(node.expression.expression);
        const receiver = checker.getNonNullableType(checker.getBaseConstraintOfType(type) ?? type);
        for (const member of members.get(calledName(node)) ?? []) {
          if (member.fn !== fn && checker.isTypeAssignableTo(member.owner, receiver)) pass(member.fn, node.arguments);
        }
      } else if (ts.isIdentifier(node)) {
        // A function that is handed on, as in `list.forEach(run)`, gets arguments that we do not see.
        const ref = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : node;
        const { parent } = ref;
        if (('name' in parent && parent.name === ref) || isAlias(parent) || ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isTypeQueryNode(parent)) return;
        if (ts.isCallExpression(parent) && parent.expression === ref) return;
        const fn = namedFunction(ref, checker);
        if (fn) pass(fn, null);
      }
    });
  }
  // Texts only get added, and `mergeTexts` limits how many, so this ends. A parameter that only passes itself on stays empty.
  const passed = new Map<ts.ParameterDeclaration, Texts>(passedArgs.map(({ param }) => [param, []]));
  for (let changed = true; changed; ) {
    changed = false;
    for (const { param, arg } of passedArgs) {
      const before = passed.get(param)!;
      const after = mergeTexts([...before, ...(arg ? possibleTexts(arg, checker, passed) : [null])]);
      if (after.length === before.length) continue;
      passed.set(param, after);
      changed = true;
    }
  }
  return passed;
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
      writes: Array<{ site: WriteSite; callNode: ts.CallExpression; region: ts.CallExpression | null }>;
      callees: Set<string>;
      callSites: Array<{ targetId: string; callNode: ts.Node; awaited: boolean; returnsPromise: boolean; asCallback: boolean; region: ts.CallExpression | null }>;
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

  const passed = collectPassedTexts(program.getSourceFiles().filter((sf) => isTargetFile(relPosix(root, sf.fileName))), checker);

  for (const sf of program.getSourceFiles()) {
    const rel = relPosix(root, sf.fileName);
    if (!isTargetFile(rel)) continue;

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
        region: enclosingAtomicRegion(node, owner.node),
      });
    };

    const visit = (node: ts.Node) => {
      if (ts.isPropertyAccessExpression(node)) {
        // Reading a getter or assigning to a setter runs its body, like a call.
        for (const accessor of usedClassAccessors(node, checker)) {
          const owner = enclosingNamedFunction(node) ?? moduleLevelOwner(node);
          addCallSite(ensureFn(owner.node, rel, owner.symbol, owner.isAsync), accessor, node, owner);
        }
      }
      if (ts.isCallExpression(node)) {
        const owner = enclosingNamedFunction(node) ?? moduleLevelOwner(node);
        const entry = ensureFn(owner.node, rel, owner.symbol, owner.isAsync);

        const decl = checker.getResolvedSignature(node)?.declaration;
        if (decl && ts.isFunctionLike(decl)) addCallSite(entry, decl, node, owner);
        // `storage.transaction(save)` and `ids.map(save)` run `save`, like an inline callback.
        if (INLINE_CALLBACK_WRAPPERS.has(calledName(node))) {
          for (const arg of node.arguments.flatMap(callbackChoices)) {
            const callback = namedFunction(arg, checker);
            if (callback) addCallSite(entry, callback, arg, owner, true);
          }
        }

        const classified = classifyWriteCall(node, checker, rel, owner.node, passed);
        if (classified) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          const region = enclosingAtomicRegion(node, owner.node);
          const atomicRegion = atomicRegionFor(regionKey(region) ?? transactionObjectRegion(node, checker), [classified.store]);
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
          entry.writes.push({ site, callNode: node, region });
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
      if (cs.region) invokedInsideTx.add(cs.targetId);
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
      node: ts.Node;
      awaited: boolean;
      promiseChained: boolean;
      asyncStore: boolean;
      inLoop: boolean;
      /** Writes through a transaction object that the caller passed in. They commit together, also from a loop. */
      inOneTransaction?: boolean;
      onlyPrepares: boolean;
      direct: boolean;
      asCallback: boolean;
    };
    const steps: Step[] = [];
    const byRegion = new Map<string, Step>();
    const addStep = (step: Step, regionId: string | null, region: ts.CallExpression | null): void => {
      const known = regionId ? byRegion.get(regionId) : undefined;
      if (known) {
        // Another write of the same commit.
        known.awaited ||= step.awaited;
        known.asyncStore ||= step.asyncStore;
        return;
      }
      // A transaction runs once, where it is called. A loop inside it does not repeat it.
      if (regionId?.startsWith('transaction')) {
        if (region) [step.node, step.inLoop] = [region, isInsideLoop(region, entry.node)];
        else step.inOneTransaction = true;
      }
      if (regionId) byRegion.set(regionId, step);
      steps.push(step);
    };
    for (const { site, callNode, region } of entry.writes) {
      addStep(
        {
          node: callNode,
          awaited: site.awaited,
          promiseChained: isPromiseChained(callNode, entry.node),
          asyncStore: ASYNC_STORES.has(site.store),
          inLoop: isInsideLoop(callNode, entry.node),
          onlyPrepares: site.operation.startsWith('d1.prepare('),
          direct: true,
          asCallback: false,
        },
        site.atomicRegion,
        region,
      );
    }
    for (const cs of asyncControlFlow ? writingCallSites : []) {
      const targetStores = [...getStores(cs.targetId)];
      addStep(
        {
          node: cs.callNode,
          awaited: cs.awaited || cs.returnsPromise,
          promiseChained: isPromiseChained(cs.callNode, entry.node),
          asyncStore: targetStores.some((s) => ASYNC_STORES.has(s)),
          inLoop: isInsideLoop(cs.callNode, entry.node),
          onlyPrepares: !directFlow && !cs.region && !executesWrite(cs.targetId),
          direct: false,
          asCallback: cs.asCallback,
        },
        atomicRegionFor(regionKey(cs.region), targetStores),
        cs.region,
      );
    }

    const effectiveSteps = steps.filter((s) => !s.onlyPrepares);
    const pauses = pausesIn(entry.node);
    const isStatementBuilderOnly =
      entry.writes.length > 0 &&
      entry.writes.every((w) => w.site.operation.startsWith('d1.prepare(')) &&
      writingCallSites.length === 0;

    const hasAwaitedLoopWrite = effectiveSteps.some(
      (s) =>
        !s.inOneTransaction &&
        (((s.awaited || s.promiseChained || s.asyncStore) && (directFlow || s.direct ? s.inLoop : isInsideLoop(s.node, runningFunction(s.node, entry.node)))) ||
          isInLoopWithAwait(s.node, s.direct ? entry.node : runningFunction(s.node, entry.node))),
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
            pauseBetween(effectiveSteps[i].node, effectiveSteps[j].node, pauses, checker))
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
    if (hasSequentialPair) {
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
