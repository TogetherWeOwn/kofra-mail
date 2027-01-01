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

/** `null` is a text that we cannot read. `undefined` is a value that is left out, so that a default can take its place. */
type Texts = ReadonlyArray<string | null | undefined>;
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
  const text = (part: string | null | undefined) => (part === null ? UNREADABLE : String(part));
  return mergeTexts(before.flatMap((b) => after.map((a) => (b === null && a === null ? null : text(b) + text(a)))));
}

/** The one text that stands for all possible ones: a write if any is one, unreadable if any is, else a read. */
function pickSqlText(texts: Texts): string | null {
  const known = texts.filter((text) => text !== undefined);
  return known.find(isMutatingSqlText) ?? (known.some(isUnreadableSqlText) ? null : (known[0] ?? null));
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
type AssignmentSite = ts.BinaryExpression | ts.ForOfStatement | ts.ForInStatement | ts.PrefixUnaryExpression | ts.PostfixUnaryExpression;
const reassignments = new WeakMap<ts.Declaration, Reassignment[]>();
const assignmentSites = new WeakMap<ts.SourceFile, AssignmentSite[]>();

function assignmentsIn(file: ts.SourceFile) {
  const cached = assignmentSites.get(file);
  if (cached) return cached;
  const sites: AssignmentSite[] = [];
  const visit = (n: ts.Node): void => {
    if ((ts.isBinaryExpression(n) && isAssignment(n.operatorToken.kind)) || ts.isForOfStatement(n) || ts.isForInStatement(n) ||
        ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) &&
          (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken))) sites.push(n);
    ts.forEachChild(n, visit);
  };
  visit(file);
  assignmentSites.set(file, sites);
  return sites;
}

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
    if (ts.isElementAccessExpression(target)) {
      const key = checker.getTypeAtLocation(target.argumentExpression);
      return key.isStringLiteral() && checker.getTypeAtLocation(target.expression).getProperty(key.value)?.valueDeclaration === decl;
    }
    const id = ts.isPropertyAccessExpression(target) ? target.name : target;
    return (ts.isIdentifier(id) || ts.isPrivateIdentifier(id)) && id.text === name && checker.getSymbolAtLocation(id)?.valueDeclaration === decl;
  };
  for (const n of assignmentsIn(decl.getSourceFile())) {
    if (ts.isBinaryExpression(n)) {
      const target = unwrapExpression(n.left);
      if (isTarget(target)) {
        const whole = ts.isIdentifier(target) || ts.isPropertyAccessExpression(target);
        found.push({ value: whole ? n.right : null, appends: n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken });
      }
    } else if (isTarget('operand' in n ? n.operand : n.initializer)) {
      found.push({ value: null, appends: false });
    }
  }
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

const isUndefined = (expr: ts.Expression) => ts.isVoidExpression(expr) || (ts.isIdentifier(expr) && expr.text === 'undefined');

/** A default takes the place of a value that is left out, and only of that one. */
function withDefault(texts: Texts, fallback: () => Texts): Texts {
  return texts.includes(undefined) ? mergeTexts([...texts.filter((text) => text !== undefined), ...fallback()]) : texts;
}

/** Every text that a parameter has inside its function. */
function passedTo(param: ts.ParameterDeclaration, passed: PassedTexts | undefined, read: (e: ts.Expression) => Texts): Texts {
  const texts = passed?.get(param) ?? [null];
  return param.initializer ? withDefault(texts, () => read(param.initializer!)) : texts;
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
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) return withDefault(read(expr.left), () => read(expr.right));
  if (isUndefined(expr)) return [undefined];
  if (ts.isIdentifier(expr)) {
    const decl = declarationOf(expr, checker);
    if (decl && (ts.isParameter(decl) || ts.isVariableDeclaration(decl))) {
      // Stands for the earlier text of a variable inside its own new value: `query = query + ' LIMIT 1'`.
      const earlier = `\0${decl.getStart()}\0`;
      if (seen.has(earlier)) return [earlier];
      if (seen.has(decl)) return [null];
      const next = new Set(seen).add(decl);
      const assigned = reassignedValues(decl, checker);
      const startsUndefined = ts.isVariableDeclaration(decl) && !decl.initializer && ts.isVariableStatement(decl.parent.parent) && assigned.length > 0;
      const first = ts.isParameter(decl) ? passedTo(decl, passed, (e) => read(e, next)) : startsUndefined ? [undefined] : read(decl.initializer, next);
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
        const verbs = starts.some((text) => text?.trim() === '') ? appended.filter((text) => STARTS_WITH_WRITE.test(withoutComments(text))) : [];
        if (appended.length === 0) return mergeTexts([...starts, ...wrapped]);
        // Text is only added to a variable that has one by then.
        return mergeTexts([...joinTexts([...starts, ...wrapped].filter((text) => text !== undefined), [appended.join('')]), ...verbs]);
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
    return mergeTexts(read(expr.argumentExpression).flatMap((key) => (key === null || key === undefined ? [null] : readAll(possibleProperties(expr.expression, key, checker, new Set())))));
  }
  return [null];
}

const withoutComments = (sql: string) => sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' ');

function isMutatingSqlText(sql: string | null | undefined): boolean {
  if (sql === null || sql === undefined) return false;
  const stripped = withoutComments(sql).trim();
  if (/^(SELECT|EXPLAIN|PRAGMA)\b/i.test(stripped)) return false;
  return MUTATING_SQL.test(stripped);
}

/** The verb is missing, so this can be a write: `build() + ' RETURNING id'`, also after a comment. */
function isUnreadableSqlText(sql: string | null): boolean {
  return sql === null || /^[\s;]*\?/.test(withoutComments(sql));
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

const isDeclaredIn = (symbol: ts.Symbol | undefined, names: readonly string[]): boolean =>
  !!symbol?.declarations?.some(({ parent }) => (ts.isInterfaceDeclaration(parent) || ts.isClassLike(parent)) && names.includes(parent.name?.text ?? ''));

/** The method belongs to one of these types, also behind `type Upload = Pick<R2MultipartUpload, 'complete'>`. */
function isMemberOf(access: ts.PropertyAccessExpression, checker: ts.TypeChecker, names: readonly string[]): boolean {
  return typeNameIncludes(checker, checker.getTypeAtLocation(access.expression), names) || isDeclaredIn(checker.getSymbolAtLocation(access.name), names);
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

/** Owner for code outside every named function, so that a write there is reported and not dropped. Code that the module runs itself is one workflow. */
function moduleLevelOwner(node: ts.Node): WriteOwner {
  let cur = node;
  const runsNow = !ts.findAncestor(node, ts.isFunctionLike);
  while (!ts.isSourceFile(cur.parent)) {
    if (!runsNow && ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name) && ts.isSourceFile(cur.parent.parent.parent)) {
      return { node: cur, symbol: cur.name.text, isAsync: containsAsyncFunction(cur) };
    }
    cur = cur.parent;
  }
  if (!runsNow && ts.isExportAssignment(cur)) return { node: cur, symbol: 'default', isAsync: containsAsyncFunction(cur) };
  return { node: cur.parent, symbol: '<module>', isAsync: containsAsyncFunction(cur) || pausesIn(cur.parent).some((p) => p.fn === cur.parent) };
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
      if (ts.isCallExpression(parent) && isInlineCallback(parent, cur)) {
        cur = parent.parent;
        continue;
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
    const inline = ts.isCallExpression(cur.parent) && isInlineCallback(cur.parent, cur);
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

/** Only a transaction the outer callback waits for belongs to its commit. */
function joinsTransaction(inner: ts.CallExpression, outer: ts.CallExpression): boolean {
  const callback = outer.arguments[0];
  if (!callback || ts.findAncestor(inner, ts.isFunctionLike) !== unwrapExpression(callback)) return false;
  let result: ts.Expression = inner;
  while (ts.isExpression(result.parent) && unwrapExpression(result.parent) === inner) result = result.parent;
  return ts.isAwaitExpression(result.parent) || ts.isReturnStatement(result.parent) || ts.isArrowFunction(result.parent);
}

/** The transaction or batch call around a node. */
function enclosingAtomicRegion(node: ts.Node, boundary: ts.Node, checker: ts.TypeChecker): ts.CallExpression | null {
  let region: ts.CallExpression | null = null;
  for (let cur: ts.Node | undefined = node.parent; cur && cur !== boundary; cur = cur.parent) {
    if (!ts.isCallExpression(cur)) continue;
    if (calledName(cur) === 'batch') return region ?? cur;
    if (!ATOMIC_WRAPPER_NAMES.has(calledName(cur))) continue;
    if (region) {
      if (calledName(cur) !== 'transaction' || calledName(region) !== 'transaction' || !joinsTransaction(region, cur) ||
          !ts.isPropertyAccessExpression(cur.expression) || !ts.isPropertyAccessExpression(region.expression) ||
          !isMemberOf(cur.expression, checker, ['DurableObjectStorage']) ||
          identityOf(cur.expression.expression, checker) !== identityOf(region.expression.expression, checker)) break;
    }
    region = cur;
  }
  return region;
}

const regionKey = (region: ts.CallExpression | null) => region && `${calledName(region)}@${region.getStart()}`;

/** A Durable Object transaction cannot roll back R2, D1, S3, a queue or an RPC, so a write to one of them is its own step. */
function atomicRegionFor(region: string | null, stores: Iterable<StoreKind>): string | null {
  if (region?.startsWith('transaction') && ![...stores].every((s) => TRANSACTION_STORES.has(s))) return null;
  return region;
}

const identityAtSite = (object: ts.Expression) => `@${object.getStart()}:${object.end}`;

/** Reading a chain of local const bindings can preserve a parameter's identity across iterator advances. */
function stableReceiverIdentity(object: ts.Expression, scope: ts.Node, checker: ts.TypeChecker): string | undefined {
  let receiver = unwrapExpression(object);
  while (ts.isIdentifier(receiver)) {
    const decl = declarationOf(receiver, checker);
    if (!decl || checker.getSymbolAtLocation(receiver)?.declarations?.length !== 1) return;
    if (ts.isParameter(decl) && decl.parent === scope && !decl.initializer && !decl.dotDotDotToken &&
        ts.isExternalModule(decl.getSourceFile()) && !reassignedValues(decl, checker).length) return `@${decl.getStart()}`;
    if (!ts.isVariableDeclaration(decl) || !ts.isVariableDeclarationList(decl.parent) ||
        !(decl.parent.flags & ts.NodeFlags.Const) || !decl.initializer || decl.end > receiver.getStart()) return;
    const statement = decl.parent.parent;
    if (!ts.isVariableStatement(statement) || !ts.isBlock(statement.parent) ||
        !contains(statement.parent, receiver) || ts.findAncestor(decl, ts.isFunctionLike) !== scope ||
        reassignedValues(decl, checker).length) return;
    receiver = unwrapExpression(decl.initializer);
  }
}

/** Resolve the receiver at the point of use. Undefined means all paths prove it was skipped. */
function receiverIdentity(object: ts.Expression, checker: ts.TypeChecker): string | undefined {
  const scope = enclosingNamedFunction(object)?.node ?? object.getSourceFile();
  const stable = stableReceiverIdentity(object, scope, checker);
  // Keep the receiver only if every reachable iterator path agrees.
  const pending = [new Map<string, boolean>()];
  // Share the traversal budget across replays, including callbacks that extend a collection.
  let remainingSteps = 10_000;
  let identity: string | undefined;
  while (pending.length && remainingSteps > 0) {
    const guards = pending.pop()!;
    const path = resolveIdentity(object, scope, checker, guards, remainingSteps - 1);
    remainingSteps = path.remainingSteps;
    if (path.incomplete) return identityAtSite(object);
    // Cursor changes cannot affect an immutable binding. Once visited, its identity
    // holds even if other paths skip evaluating it.
    if (stable && path.reachedWithoutGuess) return stable;
    if (path.split) {
      pending.push(new Map(guards).set(path.split, false), new Map(guards).set(path.split, true));
    } else if (path.reached) {
      if (identity !== undefined && identity !== path.value) return identityAtSite(object);
      identity = path.value;
    } else if (!path.excluded) {
      return identityAtSite(object);
    }
  }
  return pending.length ? identityAtSite(object) : identity;
}

function identityOf(object: ts.Expression, checker: ts.TypeChecker): string {
  return receiverIdentity(object, checker) ?? identityAtSite(object);
}

function resolveIdentity(object: ts.Expression, scope: ts.Node, checker: ts.TypeChecker, guards: Map<string, boolean>, remainingSteps: number) {
  let frame = '';
  let evaluationEnd = object.end;
  let optional = false;
  let reached = false;
  let reachedWithoutGuess = false;
  let excluded = false;
  let assumedControlFlow = false;
  let assumedReceiverArm = false;
  let split: string | undefined;
  let callbackThrowGuard: string | undefined;
  let iteratorMethodGuard: string | undefined;
  let mapLookupGuard: string | undefined;
  // A single simulated pass cannot prove that a later iteration or invocation
  // also skips the receiver.
  const repeated = ts.findAncestor(object, (node) => node === scope ? 'quit' : ts.isIterationStatement(node, false) || ts.isFunctionLike(node));
  const exclude = (node: ts.Node, returns?: Set<string>) => {
    if (!returns && !optional && !repeated && !assumedControlFlow && contains(node, object)) excluded = true;
  };
  const guardVisits = new Map<string, number>();
  let branchGuard: string | undefined;
  // Cursor writes are local to a branch until its reachable exits are joined.
  const cursorBranches: Map<View, Set<number>>[] = [];
  const setCursors = (view: View, cursors: Set<number>) => {
    if (cursors.size === view.cursors.size && [...cursors].every((cursor) => view.cursors.has(cursor))) return;
    const entry = cursorBranches.at(-1);
    if (entry && !entry.has(view)) entry.set(view, view.cursors);
    view.cursors = cursors;
  };
  const branch = <T>(action: () => T, guard?: string) => {
    const outer = optional;
    const outerGuard = branchGuard;
    optional = true;
    branchGuard = guard ?? outerGuard;
    const entry = new Map<View, Set<number>>();
    cursorBranches.push(entry);
    const exit = new Map<View, Set<number>>();
    try {
      return { result: action(), exit };
    } finally {
      cursorBranches.pop();
      optional = outer;
      branchGuard = outerGuard;
      for (const [view, cursors] of entry) {
        exit.set(view, view.cursors);
        view.cursors = cursors;
      }
    }
  };
  const joinCursors = (exits: Map<View, Set<number>>[]) => {
    const joined = new Map<View, { cursors: Set<number>; changed: number }>();
    for (const exit of exits) {
      for (const [view, cursors] of exit) {
        const state = joined.get(view) ?? { cursors: new Set<number>(), changed: 0 };
        for (const cursor of cursors) state.cursors.add(cursor);
        state.changed++;
        joined.set(view, state);
      }
    }
    for (const [view, { cursors, changed }] of joined) {
      if (changed < exits.length) {
        for (const cursor of view.cursors) cursors.add(cursor);
      }
      setCursors(view, cursors);
    }
  };
  const possibly = <T>(action: () => T): T => {
    const { result, exit } = branch(action);
    joinCursors([exit, new Map()]);
    return result;
  };
  const id = (node: ts.Node) => `${frame}@${node.getStart()}:${node.end}`;
  // A closure retains the live local variables of one invocation, including later assignments.
  type Locals = Map<ts.Declaration, string>;
  let scopes: Locals[] = [new Map()];
  const ownerOf = (decl: ts.Declaration) => scopes.find((locals) => locals.has(decl)) ?? scopes[scopes.length - 1];
  const captures = new Map<string, Locals[]>();
  let invocation = 0;
  const objects = new Map<string, Map<string, string>>();
  const arrays = new Map<string, number>();
  // A trailing spread can end early without moving any of its yielded entries.
  const optionalArrayTail = new Map<string, number>();
  // Entries before this index are unaffected by conditional collection changes.
  const uncertainCollections = new Map<string, number>();
  // Replay a conditional mutation when a later iterator read depends on it.
  const collectionGuards = new Map<string, string>();
  const markUncertain = (owner: string, from = 0) => {
    optionalArrayTail.delete(owner);
    uncertainCollections.set(owner, Math.min(from, uncertainCollections.get(owner) ?? from));
    if (branchGuard && !collectionGuards.has(owner)) collectionGuards.set(owner, branchGuard);
  };
  // An entry that is only present on some paths still participates in iteration.
  type MapEntry = [key: string, value: string, mayBeAbsent?: boolean];
  const maps = new Map<string, Map<string, MapEntry>>();
  const mapsWithUnknownKeys = new Set<string>();
  const mapsWithUncertainInput = new Set<string>();
  // Replay the mutation when a test of a possibly absent lookup narrows reachability.
  const lookupGuards = new Map<string, string>();
  const sets = new Set<string>();
  type GeneratorCompletion = { flow: Flow; values: Set<string> };
  type GeneratorResume = { kind: 'return'; value: string } | { kind: 'throw' };
  type View = {
    owner: string; iterator: Generator<string, GeneratorCompletion | void>; buffer: string[]; cursors: Set<number>;
    completion?: Set<string>;
    exhausted?: boolean; escaped?: boolean; body?: ts.Block; kind?: string;
    finalizerDepth?: number; protectedCursors?: Set<number>; unknownOwnProperty?: boolean;
  };
  const closed = -1;
  const generatorThrow = Symbol();
  const views = new Map<string, View>();
  const iteratorResults = new Set<string>();
  const fields = (owner: string) => {
    const known = objects.get(owner);
    if (known) return known;
    const created = new Map<string, string>();
    objects.set(owner, created);
    return created;
  };
  const sources = new Map<string, ts.Node>();
  // Save the value produced at evaluation time. Reading an expression again must
  // neither repeat a side effect nor substitute a later value for the original.
  const results = new Map<ts.Expression, string>();
  const conditionalGuards = new Map<string, string>();
  const negatedBooleans = new Map<string, string>();
  const variableSpreadLength = new Set<ts.CallExpression>();
  // An opaque sequence can supply arbitrarily many values after a known prefix.
  const opaqueArguments = new Map<ts.CallExpression, number>();
  const opaqueTails = new Map<string, number>();
  const markOpaqueTail = (owner: string, from: number) => {
    opaqueTails.set(owner, Math.min(from, opaqueTails.get(owner) ?? Infinity));
    markUncertain(owner, from);
  };
  let resuming: string | undefined;
  type Access = { owner: string; key: string };
  const accesses = new Map<ts.Expression, Access>();
  const skipped = new Map<ts.Expression, 'always' | 'maybe'>();
  const active = new Set<ts.Node>();
  const alternatives = new Map<string, Set<string>>();
  const choice = (site: ts.Node, options: Set<string>) => {
    if (options.size === 1) return [...options][0];
    if (!options.size) return id(site);
    const values = new Set([...options].flatMap((o) => [...(alternatives.get(o) ?? [o])]));
    if (values.size === 1) return [...values][0];
    const key = `${id(site)}?${[...values].join('|')}`;
    alternatives.set(key, values);
    return key;
  };
  const iteratorKey = '\0Symbol.iterator';
  const keyOf = (name: ts.Expression) => {
    const type = checker.getTypeAtLocation(name);
    if (type.flags & ts.TypeFlags.UniqueESSymbol && type.symbol?.name === 'iterator' &&
        type.symbol.declarations?.some((decl) => decl.getSourceFile().hasNoDefaultLib &&
          ts.isInterfaceDeclaration(decl.parent) && decl.parent.name.text === 'SymbolConstructor')) return iteratorKey;
    return type.isStringLiteral() || type.isNumberLiteral() ? String(type.value) : '*';
  };
  const propertyKey = (name: ts.PropertyName) =>
    ts.isComputedPropertyName(name) ? keyOf(name.expression) : name.getText().replace(/^['"]|['"]$/g, '');
  const source = (node: ts.Node) => {
    const key = id(node);
    sources.set(key, node);
    if (ts.isFunctionLike(node)) captures.set(key, scopes);
    return key;
  };
  const member = (owner: string, key: string, access: ts.Node) => {
    const origin = sources.get(owner);
    return (origin && checker.getTypeAtLocation(origin).getProperty(key)) ??
      (ts.isPropertyAccessExpression(access) ? checker.getTypeAtLocation(access.expression).getProperty(key) : undefined);
  };
  const readField = (owner: string, key: string, access: ts.Node, self: string): string => {
    const possible = alternatives.get(owner);
    if (possible) return choice(access, new Set([...possible].map((o) => readField(o, key, access, self))));
    const properties = fields(owner);
    if (key === 'length' && arrays.has(owner)) return uncertain(owner) ? id(access) : `number:${lengthOf(owner)}`;
    const opaqueFrom = opaqueTails.get(owner);
    if (opaqueFrom !== undefined && /^\d+$/.test(key) && Number(key) >= opaqueFrom) {
      return choice(access, new Set([id(access), 'undefined', ...[...properties]
        .filter(([index]) => /^\d+$/.test(index) && Number(index) >= opaqueFrom).map(([, value]) => value)]));
    }
    if (/^\d+$/.test(key) && Number(key) >= (uncertainCollections.get(owner) ?? Infinity)) {
      return choice(access, new Set([...properties.values(), 'undefined']));
    }
    if (key === '*') return choice(access, new Set([id(access), ...properties.values()]));
    if (properties.has('*')) return id(access);
    const known = properties.get(key);
    if (known) return known;
    if (arrays.has(owner) && /^\d+$/.test(key)) return 'undefined';
    const symbol = member(owner, key, access);
    const getter = symbol?.declarations?.find(ts.isGetAccessor);
    if (getter) return invoke(getter, [], owner, access);
    const decl = symbol?.valueDeclaration;
    const origin = sources.get(owner);
    if ((!symbol || (symbol.flags & ts.SymbolFlags.Optional)) && origin && ts.isObjectLiteralExpression(origin) &&
        !origin.properties.some((p) => ts.isSpreadAssignment(p) || (p.name && ts.isComputedPropertyName(p.name)))) return 'undefined';
    if (decl && decl.parent === sources.get(owner)) {
      if (ts.isShorthandPropertyAssignment(decl)) return read(decl.name, self);
      if (ts.isPropertyAssignment(decl)) return read(decl.initializer, self);
    }
    return `${owner}.${key}`;
  };
  const takesRight = (expr: ts.BinaryExpression, self: string) => {
    const op = expr.operatorToken.kind;
    const and = op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.AmpersandAmpersandEqualsToken;
    const or = op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.BarBarEqualsToken;
    const coalesce = op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.QuestionQuestionEqualsToken;
    if (!and && !or && !coalesce) return null;
    const test = truth(expr.left, self, coalesce);
    return test === undefined ? undefined : test === and;
  };
  const read = (expression: ts.Expression, self: string): string => {
    const expr = unwrapExpression(expression);
    const result = results.get(expr);
    if (result !== undefined) return result;
    if (isUndefined(expr)) return 'undefined';
    if (expr.kind === ts.SyntaxKind.ThisKeyword) {
      if (!sources.has(self)) sources.set(self, expr);
      return self;
    }
    if (ts.isAwaitExpression(expr)) return read(expr.expression, self);
    if (ts.isConditionalExpression(expr)) {
      const test = truth(expr.condition, self);
      if (test !== undefined) return read(test ? expr.whenTrue : expr.whenFalse, self);
      return choice(expr, new Set([read(expr.whenTrue, self), read(expr.whenFalse, self)]));
    }
    if (ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.ExclamationToken) {
      const test = truth(expr.operand, self);
      if (test !== undefined) return String(!test);
      const operand = read(expr.operand, self);
      const value = booleanGuard(operand);
      if (value) return negateBoolean(operand, value);
    }
    if (ts.isBinaryExpression(expr)) {
      const op = expr.operatorToken.kind;
      if (op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsEqualsToken) {
        const a = read(expr.left, self);
        const b = read(expr.right, self);
        const left = primitive(a);
        const right = primitive(b);
        const equal = op === ts.SyntaxKind.EqualsEqualsEqualsToken;
        if (left !== undefined && right !== undefined) return String((left === right) === equal);
        if (a === b && !alternatives.has(a)) return String(equal);
        const operand = typeof left === 'boolean' ? b : a;
        const test = typeof left === 'boolean' ? left : right;
        const guard = booleanGuard(operand);
        if (typeof test === 'boolean' && guard) return test === equal ? operand : negateBoolean(operand, guard);
      }
      const right = takesRight(expr, self);
      if (right === undefined) return choice(expr, new Set([read(expr.left, self), read(expr.right, self)]));
      if (right !== null) return read(right ? expr.right : expr.left, self);
    }
    if (ts.isCallExpression(expr)) return source(expr);
    if (ts.isPropertyAccessExpression(expr)) return readField(read(expr.expression, self), expr.name.text, expr, self);
    if (ts.isElementAccessExpression(expr)) return readField(read(expr.expression, self), elementKey(expr.argumentExpression, self), expr, self);
    if (!ts.isIdentifier(expr)) return source(expr);
    const decl = declarationOf(expr, checker);
    if (!decl) return id(expr);
    const bound = ownerOf(decl).get(decl);
    if (bound) return bound;
    if (ts.isVariableDeclaration(decl) && decl.initializer && !active.has(decl)) {
      active.add(decl);
      const value = read(decl.initializer, self);
      active.delete(decl);
      return value;
    }
    // A closure still reads its enclosing function's parameters.
    const key = `@${decl.getStart()}`;
    sources.set(key, decl);
    return key;
  };

  const primitive = (value: string) => {
    if (value?.startsWith('number:')) return Number(value.slice(7));
    if (value === 'true' || value === 'false') return value === 'true';
    const negated = negatedBooleans.get(value);
    const decision = guards.get(negated ?? value);
    if (decision !== undefined) return negated ? !decision : decision;
    const n = sources.get(value);
    if (!n) return undefined;
    if (ts.isStringLiteralLike(n)) return n.text;
    if (ts.isNumericLiteral(n)) return Number(n.text);
    if (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(n.operand)) return -Number(n.operand.text);
    if (n.kind === ts.SyntaxKind.TrueKeyword || n.kind === ts.SyntaxKind.FalseKeyword) return n.kind === ts.SyntaxKind.TrueKeyword;
    if (n.kind === ts.SyntaxKind.NullKeyword) return null;
    return undefined;
  };
  const booleanGuard = (value: string) => {
    const negated = negatedBooleans.get(value);
    if (negated) return negated;
    const origin = sources.get(value);
    if (origin && ts.isParameter(origin) && (checker.getTypeAtLocation(origin).flags & ts.TypeFlags.Boolean)) return value;
  };
  const negateBoolean = (value: string, guard: string) => {
    if (value !== guard) return guard;
    const negated = `!${guard}`;
    negatedBooleans.set(negated, guard);
    return negated;
  };
  const literal = (expr: ts.Expression, self: string) => primitive(read(expr, self));
  const elementKey = (expr: ts.Expression, self: string) => {
    const index = literal(expr, self);
    return typeof index === 'number' || typeof index === 'string' ? String(index) : keyOf(expr);
  };
  const calculate = (op: ts.SyntaxKind, left: string, right: string): string | undefined => {
    const a = primitive(left);
    const b = primitive(right);
    if (typeof a !== 'number' || typeof b !== 'number') return;
    let value: number;
    switch (ts.tokenToString(op)?.replace(/=$/, '')) {
      case '+': value = a + b; break;
      case '-': value = a - b; break;
      case '*': value = a * b; break;
      case '/': value = a / b; break;
      case '%': value = a % b; break;
      case '**': value = a ** b; break;
      case '<<': value = a << b; break;
      case '>>': value = a >> b; break;
      case '>>>': value = a >>> b; break;
      case '&': value = a & b; break;
      case '|': value = a | b; break;
      case '^': value = a ^ b; break;
      default: return;
    }
    return `number:${value}`;
  };
  const valueTruth = (key: string, nullish = false): boolean | undefined => {
    if (key === 'undefined') return false;
    if (arrays.has(key) || maps.has(key) || views.has(key) || iteratorResults.has(key)) return true;
    const source = sources.get(key);
    if (source && (ts.isObjectLiteralExpression(source) || ts.isFunctionLike(source))) return true;
    const value = primitive(key);
    if (value !== undefined) return nullish ? value !== null : !!value;
  };
  const truth = (expression: ts.Expression, self: string, nullish = false): boolean | undefined => {
    const expr = unwrapExpression(expression);
    if (!nullish && ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.ExclamationToken) {
      const operand = truth(expr.operand, self);
      return operand === undefined ? undefined : !operand;
    }
    const key = read(expr, self);
    mapLookupGuard ??= lookupGuards.get(key);
    const outcomes = new Set(variants(key).map((value) => valueTruth(value, nullish)));
    if (outcomes.size > 1) return;
    const known = outcomes.values().next().value;
    if (known !== undefined) return known;
    if (checker.getTypeAtLocation(expr).flags & ts.TypeFlags.Object) {
      assumedControlFlow = true;
      return true;
    }
    return undefined;
  };
  const variants = (value: string) => [...(alternatives.get(value) ?? [value])];
  const keysOf = (value: string) => new Set(variants(value).flatMap((v) => [...fields(v).keys()]));
  const copyFields = (dest: string, value: string, site: ts.Node, self: string, excluded = new Set<string>()) => {
    const keys = keysOf(value);
    for (const owner of variants(value)) {
      const obj = sources.get(owner);
      if (obj && ts.isObjectLiteralExpression(obj)) {
        for (const p of obj.properties) if (ts.isGetAccessor(p)) keys.add(propertyKey(p.name));
      }
    }
    for (const key of keys) {
      if (!excluded.has(key)) fields(dest).set(key, readField(value, key, site, self));
    }
  };
  const isList = (value: string) => variants(value).every((v) => arrays.has(v));
  // Iterators read the collection as they advance. Array callbacks fix the index
  // range at the start, but still fetch each element just before calling back.
  let incomplete = false;
  const indexes = (value: string) => [...keysOf(value)].filter((k) => /^\d+$/.test(k)).map(Number);
  // Deleting an element leaves a hole. Only a length write or an array operation can shrink the array.
  const lengthOf = (value: string) => variants(value).reduce((size, v) => Math.max(size, arrays.get(v) ?? 0), 0);
  function* entriesOf(owner: string, site: ts.Node, callback = false, reverse = false, visitHoles = false): Generator<MapEntry> {
    const entries = maps.get(owner);
    if (entries) {
      for (const pair of entries.values()) {
        if (--remainingSteps < 0) { incomplete = true; return; }
        yield pair;
      }
      return;
    }
    const owners = variants(owner);
    const findLengths = visitHoles ? owners.map(lengthOf) : [];
    const length = lengthOf(owner);
    let limit = length;
    for (let cursor = 0; cursor < limit; cursor++) {
      if (--remainingSteps < 0) { incomplete = true; return; }
      const index = reverse ? length - cursor - 1 : cursor;
      const present = owners.flatMap((v, i) => {
        if (visitHoles && index >= findLengths[i]) return [];
        const value = fields(v).get(String(index));
        if (value !== undefined) return [value];
        return visitHoles || (!callback && index < lengthOf(v)) ? ['undefined'] : [];
      });
      if (present.length) yield [`number:${index}`, choice(site, new Set(present))];
      if (!callback && cursor + 1 === limit) limit = lengthOf(owner);
    }
  }
  // Collection cursors read live array entries. Generators and Map/Set streams
  // share a lazy buffer so one branch can advance without erasing sibling cursors.
  const readCursor = (view: View, cursor: number, site: ts.Node, maybe: boolean): string | undefined => {
    if (cursor === closed) return;
    if (arrays.has(view.owner)) {
      if (cursor >= lengthOf(view.owner)) return;
      if (--remainingSteps < 0) { incomplete = true; return; }
      return entryValue(`number:${cursor}`, fields(view.owner).get(String(cursor)) ?? 'undefined', site, view.kind);
    }
    if (cursor < view.buffer.length) return view.buffer[cursor];
    if (view.exhausted) return;
    return advanceView(view, maybe);
  };
  const advanceView = (view: View, maybe: boolean, resume?: GeneratorResume): string | undefined => {
    if (view.body && (active.has(view.body) || --remainingSteps < 0)) { incomplete = true; return; }
    if (view.body) active.add(view.body);
    const advance = () => {
      try {
        const step = !resume ? view.iterator.next() : resume.kind === 'throw' ? view.iterator.throw(generatorThrow) :
          view.iterator.return({ flow: 'stop', values: new Set([resume.value]) });
        if (!step.done) {
          view.buffer.push(step.value);
          if (view.finalizerDepth) (view.protectedCursors ??= new Set()).add(view.buffer.length);
          return step.value;
        }
        view.exhausted = true;
        if (step.value) {
          view.completion = step.value.values;
          if (step.value.flow !== 'stop') view.completion.add('undefined');
        }
      } catch (error) {
        if (error !== generatorThrow) throw error;
        view.exhausted = true;
        if (!maybe) {
          setCursors(view, new Set([closed]));
          throw error;
        }
      }
    };
    try {
      return maybe && view.body ? possibly(advance) : advance();
    } finally {
      if (view.body) active.delete(view.body);
    }
  };
  const resumeGenerator = (view: View, site: ts.Node, resume: GeneratorResume) => {
    const throwing = resume.kind === 'throw';
    const returning = throwing ? 'undefined' : resume.value;
    const open = [...view.cursors].filter((cursor) => cursor !== closed);
    const canResume = !optional && view.cursors.size === 1 && open[0] === view.buffer.length && !view.exhausted;
    if (throwing && optional && open.length) split ??= branchGuard;
    if (canResume) {
      const value = advanceView(view, false, resume);
      if (value !== undefined) {
        setCursors(view, new Set([view.buffer.length]));
        return { value, done: 'false' };
      }
    }
    const protectedPaths = open.filter((cursor) => view.protectedCursors?.has(cursor));
    if (protectedPaths.length && (!canResume || opaqueTails.has(view.owner))) {
      // Earlier paths and unmodeled yields in a finalizer can still suspend.
      markOpaqueTail(view.owner, Math.min(...protectedPaths));
      setCursors(view, new Set([closed, ...protectedPaths.map((cursor) => cursor + 1)]));
      if (throwing) possibleThrows++;
      return { value: choice(site, new Set([returning, id(site)])), done: choice(site, new Set(['true', 'false'])) };
    }
    setCursors(view, new Set([closed]));
    if (throwing && !canResume) throw generatorThrow;
    const value = canResume && view.completion ? choice(site, view.completion) : returning;
    return { value, done: 'true' };
  };
  const closeGenerator = (view: View | undefined, site: ts.Node, value = 'undefined') =>
    view?.body ? resumeGenerator(view, site, { kind: 'return', value }) : { value, done: 'true' };
  const stepView = (view: View, site: ts.Node) => {
    const cursors = new Set<number>();
    const values = new Set<string>();
    const completions = new Set<string>();
    const tail = optionalArrayTail.get(view.owner) ?? Infinity;
    for (const cursor of view.cursors) {
      if (view.cursors.size > 1 && --remainingSteps < 0) { incomplete = true; break; }
      const value = readCursor(view, cursor, site, view.cursors.size > 1);
      cursors.add(value === undefined ? closed : cursor + 1);
      if (cursor >= tail) cursors.add(closed);
      if (value !== undefined) values.add(value);
      if (value === undefined || cursor >= tail) {
        // The completion belongs to this cursor only. Iteration consumes yielded values.
        const completion = cursor === view.buffer.length ? view.completion : undefined;
        for (const result of completion ?? ['undefined']) completions.add(result);
      }
    }
    setCursors(view, cursors);
    return { values, completions, done: cursors.has(closed) };
  };
  const nextValue = (view: View, site: ts.Node, consumer: 'pattern' | 'next') => {
    const open = [...view.cursors].filter((cursor) => cursor !== closed);
    const { values, completions, done: exhausted } = stepView(view, site);
    let done = exhausted;
    const stable = view.escaped ? 0 : stablePrefix(view.owner);
    if ((view.escaped || !optionalArrayTail.has(view.owner)) && open.some((cursor) => cursor >= stable)) {
      split ??= collectionGuards.get(view.owner);
      done = true;
      completions.add('undefined');
      setCursors(view, new Set([...view.cursors, closed]));
      const first = Math.max(stable, Math.min(...open));
      const opaque = opaqueTails.has(view.owner);
      if (opaque) {
        values.add(id(site));
        // A simulated end does not exhaust an unmodeled stream.
        setCursors(view, new Set([...view.cursors, ...open.map((cursor) => cursor + 1)]));
      }
      if (view.body) {
        for (const candidate of view.buffer.slice(first)) values.add(candidate);
        if (!view.exhausted) values.add(id(site));
      } else {
        let cursor = 0;
        for (const candidate of iterate(view.owner, site, view.kind)) {
          if (cursor++ >= first) values.add(candidate);
        }
      }
    }
    const status = done && values.size ? choice(site, new Set(['true', 'false'])) : String(done);
    // A pattern receives undefined on exhaustion, even when next().value is a return value.
    if (consumer === 'pattern') {
      if (done) values.add('undefined');
    } else {
      for (const completion of completions) values.add(completion);
    }
    return { value: choice(site, values), done: status };
  };
  const entryValue = (key: string, value: string, site: ts.Node, kind?: string) => {
    if (kind === 'entries') {
      const pair = `${id(site)}:entry:${++invocation}`;
      replaceItems(pair, [key, value]);
      return pair;
    }
    return kind === 'keys' ? key : value;
  };
  function* iterateView(view: View, site: ts.Node, onShorter?: () => void): Generator<string> {
    for (let step = stepView(view, site); step.values.size; step = stepView(view, site)) {
      if (step.done) onShorter?.();
      yield choice(site, step.values);
    }
  }
  function* iterate(owner: string, site: ts.Node, kind = maps.has(owner) && !sets.has(owner) ? 'entries' : 'values', onShorter?: () => void): Generator<string> {
    if (hasOverriddenNext(owner)) return;
    const view = views.get(owner);
    if (view) {
      yield* iterateView(view, site, onShorter);
      return;
    }
    for (const [key, value] of entriesOf(owner, site)) {
      yield entryValue(key, value, site, kind);
    }
  }
  const delegate = (value: string, site: ts.Node, owner: View): IterableIterator<string, GeneratorCompletion | void> => {
    const values = iterate(value, site);
    const view = views.get(value);
    if (!view?.body || hasOverriddenNext(value)) return values;
    const protect = () => {
      if ([...view.cursors].some((cursor) => view.protectedCursors?.has(cursor))) {
        (owner.protectedCursors ??= new Set()).add(owner.buffer.length + 1);
      }
    };
    // Forward abrupt resumes to the delegate, which can suspend again in catch or finally.
    const forward = (resume: GeneratorResume): IteratorResult<string, GeneratorCompletion> => {
      const result = resumeGenerator(view, site, resume);
      if (result.done === 'true') return { done: true, value: { flow: 'stop', values: new Set(variants(result.value)) } };
      if (result.done !== 'false') markOpaqueTail(owner.owner, owner.buffer.length);
      protect();
      return { done: false, value: result.value };
    };
    return {
      [Symbol.iterator]() { return this; },
      next() {
        const step = values.next();
        if (!step.done) protect();
        return step;
      },
      return(completion) {
        return forward({ kind: 'return', value: completion ? choice(site, completion.values) : 'undefined' });
      },
      throw() { return forward({ kind: 'throw' }); },
    };
  };
  const items = (value: string, site: ts.Node) => [...iterate(value, site)];
  const stablePrefix = (owner: string) => variants(owner).reduce((limit, variant) => Math.min(limit,
    uncertainCollections.get(variant) ?? Infinity,
    alternatives.has(owner) ? arrays.get(variant) ?? 0 : Infinity,
  ), Infinity);
  const spreadSequences = (owner: string, site: ts.Node, maybe = false) => {
    checkIteratorAdvance(owner);
    const view = views.get(owner);
    const spread = (values: string[], stable: number, position: number, opaqueFrom?: number) => {
      const prefix = Math.min(values.length, Math.max(0, stable - position));
      if (prefix < values.length) {
        values.fill(choice(site, new Set(values.slice(prefix))), prefix);
      }
      return { values, prefix, offsets: Array.from({ length: values.length - prefix + 1 }, (_, i) => i), opaqueFrom };
    };
    if (!iterable(owner)) return [spread([], 0, 0, opaqueIteration(owner))];
    if (!view) return [spread(items(owner, site), stablePrefix(owner), 0, opaqueIteration(owner))];
    const starts = view.cursors;
    const sequences = [];
    for (const start of starts) {
      const values: string[] = [];
      for (let cursor = start; ; cursor++) {
        if (starts.size > 1 && --remainingSteps < 0) { incomplete = true; break; }
        const value = readCursor(view, cursor, site, maybe || starts.size > 1);
        if (value === undefined) break;
        values.push(value);
      }
      const stable = view.escaped ? 0 : stablePrefix(view.owner);
      sequences.push(spread(values, stable, start, opaqueIteration(owner, [start])));
    }
    setCursors(view, new Set([closed]));
    return sequences;
  };
  const spreadAlternatives = (value: string, site: ts.Node) => {
    const owners = variants(value);
    if (owners.length === 1 || (owners.every(iterable) && !owners.some((owner) => views.has(owner) || opaqueTails.has(owner)))) {
      return spreadSequences(value, site);
    }
    remainingSteps -= owners.length;
    if (remainingSteps < 0) { incomplete = true; return []; }
    const paths = owners.map((owner) => branch(() => spreadSequences(owner, site, true)));
    joinCursors(paths.map(({ exit }) => exit));
    return paths.flatMap(({ result }) => result);
  };
  const hasOverriddenNext = (value: string) => {
    const view = views.get(value);
    return !!view && (fields(value).has('next') || !!view.unknownOwnProperty);
  };
  const checkIteratorAdvance = (value: string) => {
    // Implicit consumers can call an unmodeled next and leave through a catch.
    if (tryDepth && variants(value).some(hasOverriddenNext)) possibleThrows++;
  };
  const iterable = (value: string) => isList(value) || maps.has(value) || (views.has(value) && !hasOverriddenNext(value));
  const opaqueViewTail = (view: View, cursors: Iterable<number> = view.cursors): number | undefined => {
    if (!opaqueTails.has(view.owner)) return;
    const tail = stablePrefix(view.owner);
    let first = Infinity;
    let mayBeClosed = false;
    for (const cursor of cursors) {
      if (cursor === closed) mayBeClosed = true;
      else first = Math.min(first, Math.max(0, tail - cursor));
    }
    return first < Infinity ? (mayBeClosed ? 0 : first) : undefined;
  };
  // An unmodeled source can both end immediately and supply more values.
  const opaqueIteration = (value: string, cursors?: Iterable<number>): number | undefined => {
    const possible = alternatives.get(value);
    if (possible) {
      const first = Math.min(...[...possible].map((owner) => opaqueIteration(owner) ?? Infinity));
      return first < Infinity ? Math.min(first, stablePrefix(value)) : undefined;
    }
    if (!iterable(value)) return 0;
    const view = views.get(value);
    if (view) return opaqueViewTail(view, cursors);
    return opaqueTails.has(value) ? stablePrefix(value) : undefined;
  };
  const uncertain = (value: string) => alternatives.has(value) || uncertainCollections.has(value) ||
    uncertainCollections.has(views.get(value)?.owner ?? '') || (views.get(value)?.cursors.size ?? 0) > 1;
  function* arrayCallbackEntries(list: string, site: ts.Node, reverse = false, visitHoles = false) {
    const owners = variants(list);
    const unknown = { item: `${id(site)}:item`, key: `${id(site)}:index`, position: undefined, optionalEntry: true };
    const opaque = opaqueIteration(list) !== undefined;
    if (opaque && reverse) yield unknown;
    for (const [key, item] of entriesOf(list, site, true, reverse, visitHoles)) {
      const position = Number(primitive(key));
      const optionalEntry = position >= stablePrefix(list) ||
        (!visitHoles && owners.length > 1 && owners.some((owner) => !fields(owner).has(String(position))));
      yield { item, key, position, optionalEntry };
    }
    if (opaque && !reverse) yield unknown;
  }
  const replaceItems = (key: string, values: string[]) => {
    optionalArrayTail.delete(key);
    arrays.set(key, values.length);
    const properties = fields(key);
    for (const k of properties.keys()) if (/^\d+$/.test(k)) properties.delete(k);
    values.forEach((value, i) => properties.set(String(i), value));
  };
  const arrayValue = (site: ts.Node, values: string[], maySkip = false, opaqueFrom?: number) => {
    const key = source(site);
    replaceItems(key, values);
    if (opaqueFrom !== undefined) markOpaqueTail(key, opaqueFrom);
    else if (maySkip) markUncertain(key);
    return key;
  };
  const definitelyDefined = (value: string) => {
    const origin = sources.get(value);
    if (primitive(value) !== undefined || arrays.has(value) || maps.has(value) || views.has(value) || iteratorResults.has(value)) return true;
    if (!origin) return false;
    if (ts.isObjectLiteralExpression(origin) || ts.isFunctionLike(origin)) return true;
    if (!ts.isParameter(origin) || origin.questionToken) return false;
    const type = checker.getTypeAtLocation(origin);
    return (type.isUnion() ? type.types : [type]).every((part) =>
      !!(part.flags & (ts.TypeFlags.Object | ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike |
        ts.TypeFlags.BooleanLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.ESSymbolLike | ts.TypeFlags.Null)));
  };
  const withDefault = (value: string, init: ts.Expression, self: string, returns?: Set<string>, knownInput = true) => {
    if (value === 'undefined') {
      if (visit(init, self, returns) === 'throw') return;
      return read(init, self);
    }
    const candidates = variants(value);
    if (candidates.every(definitelyDefined)) {
      if (knownInput && !reached) exclude(init, returns);
      return value;
    }
    const before = possibleThrows;
    const { result: flow, exit } = branch(() => visit(init, self, returns));
    // A default that consumes an iterator must stay on the path that supplied no value.
    if (!split && (exit.size || flow === 'throw' || before !== possibleThrows)) split = conditionalGuards.get(value);
    joinCursors([exit, new Map()]);
    const values = new Set(candidates);
    values.delete('undefined');
    if (flow !== 'throw') values.add(read(init, self));
    return choice(init, values);
  };
  const knownIteration = (value: string) => iterable(value) && !uncertain(value) && !views.get(value)?.body;
  // Both binding and assignment patterns advance a live iterator one element at a time.
  const arrayPattern = (input: string, site: ts.Node, self: string) => {
    const value = acquireArrayIterator(input, site, self);
    const overridden = hasOverriddenNext(value);
    const iterator = views.get(value);
    const view = overridden ? undefined : iterator;
    // GetIterator captures next before evaluating any assignment targets or defaults.
    const method = overridden && !iterator?.unknownOwnProperty && !fields(value).has('*') ?
      fields(value).get('next') : undefined;
    const callback = method === undefined ? undefined : sources.get(method);
    const fn = callback && ts.isFunctionLike(callback) && 'body' in callback && callback.body &&
      !('asteriskToken' in callback && callback.asteriskToken) &&
      !(ts.canHaveModifiers(callback) && ts.getModifiers(callback)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) ? callback : undefined;
    const values = maps.has(value) ? iterate(value, site) : undefined;
    let done: boolean | undefined = false;
    const whenOpen = <T>(action: () => T, mayBeDone: boolean): T | undefined => mayBeDone ? possibly(() => {
      try { return action(); } catch (error) {
        if (error !== generatorThrow) throw error;
        possibleThrows++;
        return;
      }
    }) : action();
    const overrideStep = (element: ts.Node, elided = false) => {
      const unknown = () => choice(element, new Set([`${id(element)}:item`, 'undefined']));
      if (!fn) {
        checkIteratorAdvance(value);
        done = undefined;
        return unknown();
      }
      if (done === true) return 'undefined';
      if (--remainingSteps < 0) { incomplete = true; done = undefined; return unknown(); }
      const mayBeDone = done === undefined;
      const call = () => {
        thrown.delete(element);
        const result = invoke(fn, [], callbackReceiver(fn, self, value), element, method);
        if (thrown.delete(element)) throw generatorThrow;
        const readResult = (candidate: string) => {
          if (candidate === 'undefined' || primitive(candidate) !== undefined) {
            possibleThrows++;
            throw generatorThrow;
          }
          if (tryDepth && valueTruth(candidate) !== true) possibleThrows++;
          const completion = readField(candidate, 'done', element, self);
          if (thrown.delete(element)) throw generatorThrow;
          const outcomes = new Set(variants(completion).map((status) => valueTruth(status)));
          const finished = outcomes.size === 1 ? outcomes.values().next().value : undefined;
          const readItem = () => {
            const item = readField(candidate, 'value', element, self);
            if (thrown.delete(element)) throw generatorThrow;
            return item;
          };
          const item = elided || finished === true ? 'undefined' : whenOpen(readItem, finished === undefined);
          return { finished, item };
        };
        const candidates = variants(result);
        return candidates.flatMap((candidate) => whenOpen(() => readResult(candidate), candidates.length > 1) ?? []);
      };
      const outcomes = whenOpen(call, mayBeDone) ?? [];
      if (!mayBeDone && !outcomes.length) throw generatorThrow;
      done = outcomes.every(({ finished }) => finished === true) ? true :
        !mayBeDone && outcomes.every(({ finished }) => finished === false) ? false : undefined;
      const items = new Set(outcomes.flatMap(({ item }) => item === undefined ? [] : [item]));
      if (done !== false) items.add('undefined');
      return choice(element, items);
    };
    const next = (element: ts.Node, index: number, rest: boolean) => {
      if (overridden) {
        if (!rest) return overrideStep(element, ts.isOmittedExpression(element));
        const remaining: string[] = [];
        while (done === false) {
          const item = overrideStep(element);
          if (done === false) remaining.push(item);
        }
        const opaque = done === true ? undefined : remaining.length;
        done = true;
        return arrayValue(element, remaining, false, opaque);
      }
      if (!view) checkIteratorAdvance(value);
      if (rest) {
        done = true;
        const maySkip = uncertain(value);
        const cursors = view?.cursors;
        const remaining = view ? [...iterateView(view, element)] : values ? [...values] : items(value, element).slice(index);
        const opaque = view ? opaqueViewTail(view, cursors) : opaqueIteration(value);
        return arrayValue(element, remaining, maySkip, opaque === undefined ? undefined : Math.max(0, opaque - (view ? 0 : index)));
      }
      if (view) {
        const step = nextValue(view, element, 'pattern');
        done = valueTruth(step.done);
        return step.value;
      }
      if (!iterable(value) && !alternatives.has(value)) return choice(element, new Set([id(element), 'undefined']));
      if (!values) return;
      const item = values.next().value ?? 'undefined';
      if (index < stablePrefix(value)) return item;
      // A conditional change can remove entries and let a later entry or the default win.
      const candidates = new Set([item, 'undefined']);
      if (opaqueTails.has(value)) candidates.add(`${id(element)}:item`);
      let cursor = 0;
      for (const candidate of iterate(value, element)) {
        if (cursor++ >= index) candidates.add(candidate);
      }
      return choice(element, candidates);
    };
    const close = (alreadyThrowing = false) => {
      if (!iterator || done === true) return;
      const before = possibleThrows;
      try {
        // IteratorClose gets return from the iterator after the pattern has run.
        const inherited = `${value}.return`;
        const method = fields(value).get('return') ?? inherited;
        iteratorMethodGuard ??= conditionalGuards.get(method);
        if (method === inherited) {
          closeGenerator(iterator, site);
          return;
        }
        const callReturn = (target: string) => {
          if (target === inherited) {
            closeGenerator(iterator, site);
            return true;
          }
          const literal = primitive(target);
          if (target === 'undefined' || literal === null) return true;
          const fn = sources.get(target);
          if (fn && ts.isFunctionLike(fn) && 'body' in fn && fn.body) {
            thrown.delete(site);
            const result = invoke(fn, [], callbackReceiver(fn, self, value), site, target);
            if (thrown.delete(site)) throw generatorThrow;
            const results = variants(result);
            const invalid = (item: string) => item === 'undefined' || primitive(item) !== undefined;
            if (results.every(invalid)) throw generatorThrow;
            if (tryDepth && results.some((item) => invalid(item) || valueTruth(item) !== true)) possibleThrows++;
          } else {
            if (literal !== undefined || valueTruth(target) === true) throw generatorThrow;
            if (tryDepth) possibleThrows++;
          }
          return true;
        };
        const methods = variants(method);
        const outcomes = methods.map((target) => whenOpen(() => callReturn(target), done === undefined || methods.length > 1));
        if (done === false && !outcomes.some(Boolean)) throw generatorThrow;
      } catch (error) {
        if (!alreadyThrowing || error !== generatorThrow) throw error;
      } finally {
        // A close still runs on an abrupt completion, but its error is suppressed.
        if (alreadyThrowing) possibleThrows = before;
      }
    };
    const known = () => !!fn || (view ? !uncertain(value) && !view.body : knownIteration(value));
    return { next, close, known };
  };
  const bind = (decl: ts.VariableDeclaration | ts.ParameterDeclaration | ts.BindingElement, value: string, self: string,
    returns?: Set<string>, knownInput = true): 'throw' | undefined => {
    if (decl.initializer && !ts.isVariableDeclaration(decl)) {
      const initialized = withDefault(value, decl.initializer, self, returns, knownInput);
      if (initialized === undefined) return 'throw';
      value = initialized;
    }
    scopes[0].set(decl, value);
    if (ts.isIdentifier(decl.name)) return;
    const array = ts.isArrayBindingPattern(decl.name);
    const pattern = array ? arrayPattern(value, decl, self) : undefined;
    const used = new Set<string>();
    const bindElement = (element: ts.ArrayBindingElement, index: number) => {
      const before = possibleThrows;
      const item = pattern?.next(element, index, ts.isBindingElement(element) && !!element.dotDotDotToken);
      if (!ts.isBindingElement(element)) return;
      const knownElement = knownInput && (!pattern || pattern.known());
      if (item !== undefined) {
        const bindItem = () => bind(element, item, self, returns, knownElement);
        return possibleThrows === before ? bindItem() : possibly(bindItem);
      }
      const name = element.propertyName ?? element.name;
      const key = array ? String(index) : ts.isPropertyName(name) ? propertyKey(name) : '*';
      if (element.dotDotDotToken) {
        const rest = source(element);
        copyFields(rest, value, element, self, used);
        return bind(element, rest, self, returns);
      }
      used.add(key);
      const values = variants(value).map((v) => readField(v, key, element.name, self));
      return bind(element, choice(element, new Set(values)), self, returns, knownElement);
    };
    let mayThrow = false;
    for (const [index, element] of decl.name.elements.entries()) {
      if (array && !returns && element.pos >= evaluationEnd) break;
      const before = possibleThrows;
      const flow = mayThrow ? possibly(() => bindElement(element, index)) : bindElement(element, index);
      if (flow === 'throw') {
        pattern?.close(true);
        return mayThrow ? undefined : 'throw';
      }
      mayThrow ||= possibleThrows !== before;
    }
    pattern?.close();
  };

  // Track throws even inside a declaration or an invoked helper. A catch can skip the rest of the try.
  let possibleThrows = 0;
  let tryDepth = 0;
  let replayCallbackThrows = false;
  const thrown = new Set<ts.Node>();
  let detached = false;
  const callbackPass = (site: ts.CallExpression, callback: ts.SignatureDeclaration, pass: () => string, maySkip: boolean, mayThrow: boolean) => {
    const before = possibleThrows;
    const async = ts.canHaveModifiers(callback) && ts.getModifiers(callback)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
    const replay = replayCallbackThrows;
    replayCallbackThrows = !async && tryDepth > 0;
    let result: string;
    try {
      // Keep earlier throwing paths when simulating the next callback.
      result = maySkip || mayThrow ? possibly(pass) : pass();
    } finally {
      replayCallbackThrows = replay;
    }
    const completed = async || !thrown.has(site);
    if (async) {
      // An async callback reports failure through its promise.
      thrown.delete(site);
      possibleThrows = before;
    } else if (maySkip && thrown.delete(site)) possibleThrows++;
    return { result, completed, mayThrow: mayThrow || possibleThrows !== before };
  };
  const invoke = (fn: ts.SignatureDeclaration, args: string[], self: string, site: ts.Node, target = ''): string => {
    if (!('body' in fn) || !fn.body || active.has(fn)) return id(site);
    active.add(fn);
    const spread = ts.isCallExpression(site) && (variableSpreadLength.has(site) ||
      site.arguments.some((arg) => ts.isSpreadElement(arg) && uncertain(read(arg.expression, self))));
    const opaqueFrom = ts.isCallExpression(site) ? opaqueArguments.get(site) : undefined;
    const caller = frame;
    const outer = scopes;
    const callerOptional = optional;
    const callerDetached = detached;
    detached = ts.isCallExpression(site) && (!ts.isAwaitExpression(site.parent) || site.arguments.some((arg) => contains(arg, fn)));
    scopes = [new Map(), ...(captures.get(target) ?? outer)];
    frame = `${id(site)}#${++invocation}`;
    const params = fn.parameters.filter((p) => p.name.getText() !== 'this');
    const returns = new Set<string>();
    try {
      const parameterThrew = params.some((p, i) => {
        const opaque = opaqueFrom !== undefined && i >= opaqueFrom;
        const value = p.dotDotDotToken ? arrayValue(p, args.slice(i), spread) :
          args[i] ?? (opaque ? choice(p, new Set([id(p), 'undefined'])) : 'undefined');
        if (p.dotDotDotToken && opaqueFrom !== undefined) {
          markOpaqueTail(value, Math.max(0, opaqueFrom - i));
        }
        return bind(p, value, self, returns) === 'throw';
      });
      if (parameterThrew) thrown.add(site);
      else if ('asteriskToken' in fn && fn.asteriskToken && ts.isBlock(fn.body)) {
        const result = id(site);
        const iterator = resume(fn.body, self, frame, scopes, result);
        views.set(result, { owner: result, iterator, buffer: [], cursors: new Set([0]), body: fn.body });
        returns.add(result);
      } else {
        const flow = visit(fn.body, self, returns);
        if (flow === 'throw') thrown.add(site);
        if (ts.isExpression(fn.body)) returns.add(read(fn.body, self));
        else if (flow !== 'stop') returns.add('undefined');
      }
      return choice(site, returns);
    } finally {
      scopes = outer;
      frame = caller;
      optional = callerOptional;
      detached = callerDetached;
      active.delete(fn);
    }
  };
  // A generator call binds its parameters. Its body runs only when consumed.
  function* resume(body: ts.Block, self: string, localFrame: string, locals: Locals[], owner: string,
    mayExit = false, onPossibleThrow?: () => void): Generator<string, GeneratorCompletion> {
    const returns = new Set<string>();
    const pending: ts.Statement[] = [...body.statements].reverse();
    while (pending.length) {
      const statement = pending.pop()!;
      if (ts.isBlock(statement)) {
        pending.push(...[...statement.statements].reverse());
        continue;
      }
      if (ts.isTryStatement(statement)) {
        const view = views.get(owner)!;
        const finalizer = statement.finallyBlock;
        const handler = statement.catchClause?.block;
        let completion: GeneratorCompletion;
        try {
          if (finalizer) view.finalizerDepth = (view.finalizerDepth ?? 0) + 1;
          try {
            const handlePossibleThrow = handler ? () => { possibly(() => visit(handler, self, returns)); } : onPossibleThrow;
            completion = yield* resume(statement.tryBlock, self, localFrame, locals, owner, mayExit, handlePossibleThrow);
          } catch (error) {
            if (error !== generatorThrow || !handler) throw error;
            completion = yield* resume(handler, self, localFrame, locals, owner, mayExit, onPossibleThrow);
          }
        } finally {
          if (finalizer) {
            view.finalizerDepth = view.finalizerDepth! - 1;
            const final = yield* resume(finalizer, self, localFrame, locals, owner, mayExit, onPossibleThrow);
            if (final.flow === 'stop') return final;
            for (const value of final.values) returns.add(value);
            mayExit ||= !!final.flow;
          }
        }
        for (const value of completion.values) returns.add(value);
        if (completion.flow === 'stop' || completion.flow === 'throw') return { flow: completion.flow, values: returns };
        mayExit ||= !!completion.flow;
        continue;
      }
      const outer = { frame, scopes, optional, resuming };
      frame = localFrame;
      scopes = locals;
      optional ||= mayExit;
      resuming = owner;
      const before = possibleThrows;
      if (onPossibleThrow) tryDepth++;
      const pause = ts.isExpressionStatement(statement) && ts.isYieldExpression(statement.expression) ? statement.expression : undefined;
      let flow: Flow;
      if (ts.isIfStatement(statement)) {
        flow = visit(statement.expression, self, returns);
        if (flow !== 'throw') {
          const test = truth(statement.expression, self);
          const guard = test === undefined ? guardKey(statement.expression, self) : undefined;
          const decision = guard === undefined ? test : guards.get(guard);
          const otherwise = statement.elseStatement;
          if (decision === undefined) {
            const yes = branch(() => visit(statement.thenStatement, self, returns), guard);
            const no = branch(() => otherwise && visit(otherwise, self, returns), guard);
            joinCursors([yes.exit, no.exit]);
            if (yes.result === no.result) flow = yes.result;
            else {
              mayExit = true;
              if (guard && !collectionGuards.has(owner)) collectionGuards.set(owner, guard);
            }
          } else {
            const arm = decision ? statement.thenStatement : otherwise;
            if (arm) pending.push(arm);
          }
        }
      } else if (pause) {
        if (pause.expression) flow = visit(pause.expression, self, returns);
      } else flow = visit(statement, self, returns);
      const value = pause?.expression ? read(pause.expression, self) : 'undefined';
      if (pause?.asteriskToken && flow !== 'throw') checkIteratorAdvance(value);
      if (onPossibleThrow) {
        tryDepth--;
        if (flow !== 'throw' && before !== possibleThrows) {
          possibleThrows = before;
          onPossibleThrow();
          mayExit = true;
        }
      }
      ({ frame, scopes, optional, resuming } = outer);
      if (flow === 'throw' && !mayExit) throw generatorThrow;
      if (flow === 'stop' || flow === 'throw') return { flow, values: returns };
      if (flow === 'maybe' || flow === 'maybeBreak') mayExit = true;
      if (pause && mayExit) markUncertain(owner, views.get(owner)!.buffer.length);
      if (pause?.asteriskToken) {
        const view = views.get(owner)!;
        if (opaqueIteration(value) !== undefined || uncertain(value)) markOpaqueTail(owner, view.buffer.length);
        yield* delegate(value, pause, view);
      } else if (pause) yield value;
    }
    return { flow: mayExit ? 'maybe' : undefined, values: returns };
  }
  const setField = (owner: string, key: string, value: string, site: ts.Expression): 'throw' | undefined => {
    for (const target of alternatives.get(owner) ?? [owner]) {
      const view = views.get(target);
      if (view && key === '*') view.unknownOwnProperty = true;
      if (key === 'length' || key === '*' || /^\d+$/.test(key)) optionalArrayTail.delete(target);
      if (arrays.has(target) && key === 'length') {
        const length = primitive(value);
        if (optional || alternatives.has(owner) || typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) {
          markUncertain(target);
        } else {
          arrays.set(target, length);
          for (const i of indexes(target)) if (i >= length) fields(target).delete(String(i));
        }
        continue;
      }
      if (arrays.has(target) && /^\d+$/.test(key) && Number(key) >= lengthOf(target)) {
        arrays.set(target, Number(key) + 1);
        if (optional || alternatives.has(owner)) markUncertain(target);
      }
      const setter = member(target, key, site)?.declarations?.find(ts.isSetAccessor);
      if (setter?.body) {
        thrown.delete(site);
        invoke(setter, [value], target, site);
        if (!alternatives.has(owner) && thrown.has(site)) return 'throw';
      } else {
        const previous = fields(target).get(key) ?? `${target}.${key}`;
        const assigned = optional || alternatives.has(owner) ? choice(site, new Set([previous, value])) : value;
        if (branchGuard && assigned !== value && arrays.has(target) && key === iteratorKey) {
          conditionalGuards.set(assigned, branchGuard);
        }
        fields(target).set(key, assigned);
      }
    }
  };
  const write = (target: ts.Expression, value: string, self: string, returns?: Set<string>): 'throw' | undefined => {
    const left = unwrapExpression(target);
    if (ts.isIdentifier(left)) {
      const decl = declarationOf(left, checker);
      if (decl) ownerOf(decl).set(decl, optional ? choice(left, new Set([read(left, self), value])) : value);
    } else if (ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left)) {
      const owner = read(left.expression, self);
      const key = ts.isPropertyAccessExpression(left) ? left.name.text : keyOf(left.argumentExpression);
      return setField(owner, key, value, left);
    } else if (ts.isArrayLiteralExpression(left) || ts.isObjectLiteralExpression(left)) {
      if (ts.isArrayLiteralExpression(left)) {
        const pattern = arrayPattern(value, left, self);
        let mayThrow = false;
        for (const [i, element] of left.elements.entries()) {
          if (!returns && element.pos >= evaluationEnd) break;
          const before = possibleThrows;
          const evaluate = () => {
            const rest = ts.isSpreadElement(element);
            const fallback = ts.isBinaryExpression(element) && element.operatorToken.kind === ts.SyntaxKind.EqualsToken;
            const target = unwrapExpression(fallback ? element.left : rest ? element.expression : element);
            // Capture the reference before advancing the iterator or running the default.
            let assign = (assigned: string) => write(target, assigned, self, returns);
            if (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) {
              if (visit(target.expression, self, returns) === 'throw') return 'throw';
              const owner = read(target.expression, self);
              if (ts.isElementAccessExpression(target) && visit(target.argumentExpression, self, returns) === 'throw') return 'throw';
              if (!returns && target.end > evaluationEnd) return;
              const key = ts.isPropertyAccessExpression(target) ? target.name.text : elementKey(target.argumentExpression, self);
              assign = (assigned) => setField(owner, key, assigned, target);
            }
            const step = pattern.next(element, i, rest);
            if (ts.isOmittedExpression(element)) return;
            const item = step ?? readField(value, String(i), element, self);
            const finish = () => {
              const prior = possibleThrows;
              const assigned = fallback ? withDefault(item, element.right, self, returns, pattern.known()) : item;
              if (assigned === undefined) return 'throw';
              if (!returns && fallback && element.end > evaluationEnd) return;
              return possibleThrows !== prior ? possibly(() => assign(assigned)) : assign(assigned);
            };
            return possibleThrows !== before ? possibly(finish) : finish();
          };
          const flow = mayThrow ? possibly(evaluate) : evaluate();
          if (flow === 'throw') {
            pattern.close(true);
            return mayThrow ? undefined : 'throw';
          }
          mayThrow ||= possibleThrows !== before;
        }
        pattern.close();
      } else for (const element of left.properties) {
        if (ts.isPropertyAssignment(element) || ts.isShorthandPropertyAssignment(element)) {
          const field = readField(value, propertyKey(element.name), element, self);
          if (write(ts.isPropertyAssignment(element) ? element.initializer : element.name, field, self) === 'throw') return 'throw';
        }
      }
    }
  };
  const callbackReceiver = (fn: ts.SignatureDeclaration, self: string, thisArg?: string) =>
    ts.isArrowFunction(fn) ? self : thisArg ?? 'undefined';
  // GetIterator calls the array's own method before any consumer advances it.
  // Indexed array operations and Array.prototype.values do not use that method.
  const acquireArrayIterator = (input: string, site: ts.Node, self: string) => {
    const owners = variants(input);
    if (!owners.some((owner) => arrays.has(owner) && fields(owner).has(iteratorKey))) return input;
    const methods = owners.flatMap((owner) => {
      const inherited = `${owner}.${iteratorKey}`;
      const method = arrays.has(owner) ? fields(owner).get(iteratorKey) : undefined;
      if (method !== undefined) iteratorMethodGuard ??= conditionalGuards.get(method);
      return variants(method ?? inherited).map((target) => ({ owner, inherited, target }));
    });
    const acquire = ({ owner, inherited, target }: typeof methods[number]) => {
      if (target === inherited) return owner;
      const fn = sources.get(target);
      if (fn && ts.isFunctionLike(fn) && 'body' in fn && fn.body &&
          !(ts.canHaveModifiers(fn) && ts.getModifiers(fn)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword))) {
        thrown.delete(site);
        const result = invoke(fn, [], callbackReceiver(fn, self, owner), site, target);
        if (thrown.delete(site)) throw generatorThrow;
        if (views.has(result)) return result;
      }
      return `${id(site)}:iterator`;
    };
    if (methods.length === 1) return acquire(methods[0]);
    const results = new Set<string>();
    for (const method of methods) {
      possibly(() => {
        try {
          results.add(acquire(method));
        } catch (error) {
          if (error !== generatorThrow) throw error;
          possibleThrows++;
        }
      });
    }
    if (!results.size) throw generatorThrow;
    return choice(site, results);
  };
  const knownMapKey = (key: string) => key === 'undefined' || primitive(key) !== undefined;
  const mapKey = (key = 'undefined') => {
    const value = primitive(key);
    return value === undefined ? key : `${typeof value}:${String(value)}`;
  };
  const setMapEntry = (list: string, entries: Map<string, MapEntry>, argument: string, value: string, site: ts.Node, maybe = false) => {
    const key = mapKey(argument);
    const known = knownMapKey(argument);
    if (!sets.has(list) && (!known || mapsWithUnknownKeys.has(list))) {
      // An unknown key can overwrite an existing entry while keeping its position.
      if (!known) mapsWithUnknownKeys.add(list);
      for (const [candidate, entry] of entries) {
        if (--remainingSteps < 0) { incomplete = true; break; }
        if (candidate !== key && (!known || !knownMapKey(entry[0]))) {
          entry[1] = choice(site, new Set([entry[1], value]));
        }
      }
    }
    const previous = entries.get(key);
    if (maybe && !previous) markUncertain(list, entries.size);
    entries.set(key, [argument, maybe ? choice(site, new Set([previous?.[1] ?? 'undefined', value])) : value,
      maybe && (!previous || previous[2])]);
  };
  const collectionCall = (node: ts.CallExpression, list: string, method: string, args: string[], self: string): boolean => {
    const view = views.get(list);
    // An own property replaces the prototype method.
    if (fields(list).has(method) || fields(list).has('*')) return false;
    if (view && (method === 'next' || (view.body && (method === 'return' || method === 'throw')))) {
      const { value, done } = method === 'next' ? nextValue(view, node, 'next') :
        resumeGenerator(view, node, method === 'throw' ? { kind: 'throw' } : { kind: 'return', value: args[0] ?? 'undefined' });
      const result = source(node);
      iteratorResults.add(result);
      fields(result).set('value', value);
      fields(result).set('done', done);
      results.set(node, result);
      return true;
    }
    if (iterable(list) && ['keys', 'values', 'entries'].includes(method)) {
      const result = source(node);
      views.set(result, { owner: list, iterator: iterate(list, node, method), buffer: [], cursors: new Set([0]), kind: method });
      results.set(node, result);
      return true;
    }
    const entries = maps.get(list);
    if (entries) {
      const argument = args[0] ?? 'undefined';
      const key = mapKey(argument);
      const known = knownMapKey(argument);
      if (method === 'has' || method === 'delete') {
        const entry = entries.get(key);
        // Iteration can remain uncertain after reinsertion makes this key present again.
        if (sets.has(list) ? !uncertain(list) : !mapsWithUncertainInput.has(list)) {
          if (entry && !entry[2]) results.set(node, 'true');
          else if (!entry && !opaqueTails.has(list) &&
              (!entries.size || (known && [...entries.values()].every(([k]) => knownMapKey(k))))) {
            results.set(node, 'false');
          }
        }
        if (method === 'has') return true;
      }
      if (method === 'delete' || method === 'clear') {
        if (method === 'clear') {
          if (optional) {
            markUncertain(list);
            for (const entry of entries.values()) entry[2] = true;
          } else {
            entries.clear();
            mapsWithUnknownKeys.delete(list);
            mapsWithUncertainInput.delete(list);
            opaqueTails.delete(list);
            uncertainCollections.delete(list);
            collectionGuards.delete(list);
          }
        } else {
          const exact = entries.has(key);
          const checkCollisions = sets.has(list) ? !exact : !known || mapsWithUnknownKeys.has(list);
          if (exact && !optional && !checkCollisions && !opaqueTails.has(list)) {
            entries.delete(key);
            return true;
          }
          let from = 0;
          for (const [candidate, entry] of entries) {
            if (--remainingSteps < 0) { incomplete = true; break; }
            if (candidate === key && !optional) {
              if (opaqueTails.has(list)) markUncertain(list, from);
              entries.delete(candidate);
              continue;
            }
            // Removing the exact abstract entry may also remove a concrete entry it represents.
            if (candidate === key || (checkCollisions && (!known || !knownMapKey(entry[0])))) {
              if (!entry[2]) markUncertain(list, from);
              entry[2] = true;
              if (!checkCollisions) break;
            }
            from++;
          }
        }
        return true;
      }
      const callback = sources.get(args[0]);
      if (method === 'forEach' && callback && ts.isFunctionLike(callback)) {
        for (const [k, value] of entriesOf(list, node, true)) {
          const pass = () => invoke(callback, [value, k, list], callbackReceiver(callback, self, args[1]), node, args[0]);
          if (uncertain(list)) possibly(pass);
          else pass();
        }
        return true;
      }
      if (method === 'set' || method === 'add') {
        setMapEntry(list, entries, argument, (method === 'add' ? argument : args[1]) ?? 'undefined', node, optional);
        results.set(node, list);
        return true;
      }
      if (method === 'get') {
        const entry = entries.get(key);
        if (entry) {
          const value = entry[2] ? choice(node, new Set([entry[1], 'undefined'])) : entry[1];
          const guard = collectionGuards.get(list);
          if (entry[2] && guard && !guards.has(guard)) lookupGuards.set(value, guard);
          results.set(node, value);
        } else {
          const possible = new Set(['undefined']);
          if (opaqueTails.has(list)) possible.add(id(node));
          for (const [stored, value] of entries.values()) {
            if (!knownMapKey(argument) || !knownMapKey(stored)) possible.add(value);
          }
          results.set(node, choice(node, possible));
        }
        return true;
      }
    }
    if (isList(list)) {
      const input = items(list, node);
      const opaque = opaqueIteration(list);
      const reorderedTail = opaque === undefined ? undefined : 0;
      if (!alternatives.has(list)) {
        for (let i = 0; i < input.length; i++) if (!fields(list).has(String(i))) delete input[i];
      }
      let maySkip = uncertain(list);
      const index = primitive(args[0]);
      if (['has', 'includes', 'indexOf', 'lastIndexOf'].includes(method)) return true;
      if (method === 'toReversed') {
        results.set(node, arrayValue(node, input.reverse(), maySkip, reorderedTail));
        return true;
      }
      if (method === 'flat' && !args.length) {
        const values = input.flatMap((v) => isList(v) ? items(v, node) : [v]);
        results.set(node, arrayValue(node, values, maySkip || input.some(uncertain),
          input.some((item) => isList(item) && opaqueIteration(item) !== undefined) ? 0 : reorderedTail));
        return true;
      }
      if (method === 'at') {
        const position = args.length ? (typeof index === 'number' ? Math.trunc(index || 0) : undefined) : 0;
        if (position !== undefined && (!maySkip || (position >= 0 && position < stablePrefix(list)))) {
          results.set(node, input.at(position) ?? 'undefined');
        } else {
          const possible = new Set([...input, 'undefined']);
          if (opaque !== undefined) possible.add(id(node));
          results.set(node, choice(node, possible));
        }
        return true;
      }
      if (method === 'slice') {
        const start = args[0] === undefined || args[0] === 'undefined' ? 0 : index;
        const end = args[1] === undefined || args[1] === 'undefined' ? Infinity : primitive(args[1]);
        if (typeof start !== 'number' || typeof end !== 'number') {
          results.set(node, arrayValue(node, input, true, reorderedTail));
          return true;
        }
        const from = Math.trunc(start || 0);
        const to = Math.trunc(end || 0);
        if (maySkip && (from < 0 || to < 0)) {
          results.set(node, arrayValue(node, input, true, reorderedTail));
          return true;
        }
        const values = input.slice(from, to);
        const stable = stablePrefix(list);
        const prefix = Math.max(0, stable - from);
        const tail = optionalArrayTail.get(list);
        if (maySkip && to > from && to > stable && tail === undefined && prefix < values.length) {
          // A mutation can move a modeled tail entry into the slice.
          values.fill(choice(node, new Set(input.slice(stable))), prefix);
        }
        const result = arrayValue(node, values, false,
          opaque !== undefined && to > Math.max(from, opaque) ? Math.max(0, opaque - from) : undefined);
        if (maySkip && to > Math.max(from, stable)) {
          markUncertain(result, prefix);
          if (tail !== undefined) optionalArrayTail.set(result, Math.max(0, tail - from));
        }
        results.set(node, result);
        return true;
      }
      if (method === 'concat') {
        const more = args.flatMap((v) => isList(v) ? items(v, node) : [v]);
        results.set(node, arrayValue(node, [...input, ...more], maySkip || args.some(uncertain),
          args.some((item) => isList(item) && opaqueIteration(item) !== undefined) ? 0 : opaque));
        return true;
      }
      if (['push', 'pop', 'shift', 'unshift', 'reverse', 'splice', 'fill', 'copyWithin'].includes(method)) {
        const values = input.slice();
        const frontOffset = method === 'shift' ? -1 :
          method === 'unshift' && !variableSpreadLength.has(node) && !opaqueArguments.has(node) ? args.length : undefined;
        let result: string | undefined;
        if (method === 'fill' || method === 'copyWithin') {
          const start = primitive(args[1]);
          const end = primitive(args[2]);
          if (maySkip || (args[1] && typeof start !== 'number') || (args[2] && typeof end !== 'number') ||
              (method === 'copyWithin' && typeof index !== 'number')) {
            maySkip = true;
            if (method === 'fill') values.push(args[0]);
          } else {
            const from = typeof start === 'number' ? start : 0;
            const to = typeof end === 'number' ? end : values.length;
            if (method === 'fill') values.fill(args[0], from, to);
            else values.copyWithin(Number(index), from, to);
          }
          results.set(node, list);
        }
        if (method === 'push') values.push(...args);
        if (method === 'unshift') values.unshift(...args);
        if (!maySkip && (method === 'push' || method === 'unshift')) results.set(node, `number:${values.length}`);
        if (method === 'pop') result = values.pop();
        if (method === 'shift') {
          results.set(node, readField(list, '0', node, self));
          values.shift();
        }
        if (method === 'reverse') {
          values.reverse();
          results.set(node, list);
        }
        if (method === 'splice') {
          const count = args.length === 1 ? input.length : primitive(args[1]);
          if (typeof index === 'number' && typeof count === 'number' && !maySkip) {
            results.set(node, arrayValue(node, values.splice(index, count, ...args.slice(2))));
          } else {
            maySkip = true;
            values.push(...args.slice(2));
            results.set(node, arrayValue(node, input, true, reorderedTail));
          }
        }
        if (method === 'pop') {
          const possible = new Set([...input, 'undefined']);
          if (opaque !== undefined) possible.add(id(node));
          results.set(node, maySkip ? choice(node, possible) : result ?? 'undefined');
        }
        for (const owner of variants(list)) {
          if (frontOffset !== undefined && !optional && !alternatives.has(list)) {
            // Front mutations move the known entries and each tail boundary by the same amount.
            const tail = optionalArrayTail.get(owner);
            const stable = uncertainCollections.get(owner);
            const opaque = opaqueTails.get(owner);
            replaceItems(owner, values);
            if (stable !== undefined) uncertainCollections.set(owner, Math.max(0, stable + frontOffset));
            if (opaque !== undefined) opaqueTails.set(owner, Math.max(0, opaque + frontOffset));
            if (tail !== undefined) optionalArrayTail.set(owner, Math.max(0, tail + frontOffset));
          } else if (optional || maySkip) {
            if (method === 'pop' && !maySkip) markUncertain(owner, values.length);
            else {
              markUncertain(owner);
              replaceItems(owner, [...new Set([...input, ...values])]);
              const tail = opaqueTails.get(owner);
              if (method === 'shift' && tail !== undefined) markOpaqueTail(owner, Math.max(0, tail - 1));
            }
          } else replaceItems(owner, values);
        }
        return true;
      }
      const callback = sources.get(args[0]);
      if (callback && ts.isFunctionLike(callback) && (method === 'reduce' || method === 'reduceRight')) {
        let value: string | undefined = args[1];
        let mayBeEmpty = value === undefined;
        let mayThrow = false;
        for (const { key, item, position, optionalEntry } of arrayCallbackEntries(list, node, method === 'reduceRight')) {
          const outcomes = new Set<string>();
          if (mayBeEmpty) outcomes.add(item);
          // An opaque tail can supply both an initial accumulator and later callback arguments.
          const accumulator = value ?? (position === undefined ? item : undefined);
          if (accumulator !== undefined) {
            if (optionalEntry && value !== undefined) outcomes.add(value);
            const pass = callbackPass(node, callback, () => invoke(callback, [accumulator, item, key, list], self, node, args[0]),
              optionalEntry || mayBeEmpty, mayThrow);
            if (thrown.has(node)) return true;
            mayThrow = pass.mayThrow;
            if (pass.completed) outcomes.add(pass.result);
          }
          value = choice(node, outcomes);
          mayBeEmpty &&= optionalEntry;
        }
        if (value === undefined) thrown.add(node);
        else {
          if (mayBeEmpty && tryDepth) possibleThrows++;
          results.set(node, value);
        }
        return true;
      }
      if (callback && ts.isFunctionLike(callback) && ['forEach', 'map', 'flatMap', 'some', 'every', 'filter', 'find'].includes(method)) {
        const mapped: string[] = [];
        let mappedTail = method === 'map' ? opaque : reorderedTail;
        if (method === 'map') mapped.length = input.length;
        const shortCircuit = method === 'some' || method === 'every' || method === 'find';
        const runCallback = (item: string, key: string) =>
          invoke(callback, [item, key, list], callbackReceiver(callback, self, args[1]), node, args[0]);
        const found = new Set<string>();
        let mayHaveStopped = false;
        let mayThrow = false;
        let stopped = false;
        for (const { key, item, position, optionalEntry } of arrayCallbackEntries(list, node, false, method === 'find')) {
          maySkip ||= uncertain(list);
          const pass = callbackPass(node, callback, () => runCallback(item, key), optionalEntry || mayHaveStopped, mayThrow);
          if (thrown.has(node)) return true;
          mayThrow = pass.mayThrow;
          if (!pass.completed) continue;
          const result = pass.result;
          if (method === 'map' && position !== undefined) mapped[position] = result;
          if (method === 'flatMap' && position !== undefined) {
            maySkip ||= uncertain(result);
            if (isList(result) && opaqueIteration(result) !== undefined) mappedTail = 0;
            mapped.push(...(isList(result) ? items(result, node) : [result]));
          }
          if (method === 'filter') {
            const keep = primitive(result);
            if (keep === undefined) maySkip = true;
            if (position !== undefined && (keep === undefined || keep)) mapped.push(item);
          }
          if (shortCircuit) {
            const value = primitive(result);
            const test = value !== undefined ? !!value : result === 'undefined' ? false : undefined;
            if (method === 'find' && test !== false) found.add(item);
            if (test === (method !== 'every') && !optionalEntry) {
              stopped = true;
              break;
            }
            mayHaveStopped ||= test === undefined || test === (method !== 'every');
          }
        }
        if (method === 'find') {
          if (!stopped) found.add('undefined');
          results.set(node, choice(node, found));
        }
        else if (['map', 'flatMap', 'filter'].includes(method)) {
          const result = arrayValue(node, mapped, method !== 'map' && maySkip, mappedTail);
          if (method === 'map' && maySkip && mappedTail === undefined) markUncertain(result, stablePrefix(list));
          results.set(node, result);
        }
        return true;
      }
    }
    return false;
  };
  const call = (node: ts.CallExpression, self: string, args: string[], target: string, access?: Access) => {
    const calleeAccess = unwrapExpression(node.expression);
    const receiver = ts.isPropertyAccessExpression(calleeAccess) || ts.isElementAccessExpression(calleeAccess) ? calleeAccess.expression : undefined;
    const list = access?.owner;
    const method = access?.key ?? calledName(node);
    if (receiver && ts.isIdentifier(receiver) && ['Object', 'Reflect'].includes(receiver.text) && args.length) {
      if (method === 'assign') {
        for (const owner of args.slice(1)) {
          const obj = sources.get(owner);
          if (!obj || !ts.isObjectLiteralExpression(obj)) {
            setField(args[0], '*', id(node), node);
            continue;
          }
          const keys = new Set(fields(owner).keys());
          for (const p of obj.properties) keys.add(p.name ? propertyKey(p.name) : '*');
          for (const key of keys) setField(args[0], key, readField(owner, key, node, self), node);
        }
        results.set(node, args[0]);
        return;
      }
      if ((method === 'set' || method === 'defineProperty') && node.arguments[1]) {
        const key = keyOf(node.arguments[1]);
        if (method === 'set') setField(args[0], key, args[2], node);
        else if (arrays.has(args[0]) && key === 'length') setField(args[0], key, fields(args[2]).get('value') ?? id(node), node);
        else {
          const view = views.get(args[0]);
          if (view && key === '*') view.unknownOwnProperty = true;
          fields(args[0]).set(key, id(node));
        }
        return;
      }
    }
    if (list && (method === 'call' || method === 'apply')) {
      const callback = sources.get(list);
      if (callback && ts.isFunctionLike(callback)) {
        const params = method === 'call' ? args.slice(1) : args[1] && isList(args[1]) ? items(args[1], node) : [];
        results.set(node, invoke(callback, params, ts.isArrowFunction(callback) ? self : args[0], node, list));
        return;
      }
    }
    if (receiver && ts.isIdentifier(receiver) && receiver.text === 'Array' && method === 'isArray' && args.length && target === `${list}.isArray` &&
        declarationOf(receiver, checker)?.getSourceFile().isDeclarationFile && isList(args[0])) {
      results.set(node, 'true');
      return;
    }
    if (receiver && ts.isIdentifier(receiver) && receiver.text === 'Array' && method === 'from' && args.length) {
      const callback = sources.get(args[1]);
      if (!args[1] || (callback && ts.isFunctionLike(callback))) {
        const input = acquireArrayIterator(args[0], node, self);
        checkIteratorAdvance(input);
        const maySkip = uncertain(input);
        const view = views.get(input);
        const cursors = view?.cursors;
        const start = cursors?.values().next().value ?? 0;
        const owner = view?.owner ?? input;
        const mapper = callback && ts.isFunctionLike(callback) ? callback : undefined;
        const mapItem = (fn: ts.SignatureDeclaration, item: string, index: string) =>
          invoke(fn, [item, index], callbackReceiver(fn, self, args[2]), node, args[1]);
        const values: string[] = [];
        let shorter = view?.escaped || (cursors?.size ?? 0) > 1;
        let mayThrow = false;
        for (const item of iterate(input, node, undefined, () => { shorter = true; })) {
          if (!mapper) {
            values.push(item);
            continue;
          }
          const index = `number:${values.length}`;
          const prefix = Math.min(stablePrefix(owner), optionalArrayTail.get(owner) ?? Infinity);
          const optionalEntry = shorter || start + values.length >= prefix;
          const pass = callbackPass(node, mapper, () => mapItem(mapper, item, index), optionalEntry, mayThrow);
          if (thrown.has(node)) {
            closeGenerator(view, node);
            return;
          }
          mayThrow = pass.mayThrow;
          values.push(pass.result);
        }
        const opaque = opaqueIteration(input, cursors);
        if (mapper && opaque !== undefined && input !== 'undefined' && primitive(input) !== null) {
          callbackPass(node, mapper, () => mapItem(mapper, `${id(node)}:item`, `${id(node)}:index`), true, mayThrow);
        }
        results.set(node, arrayValue(node, values, maySkip || uncertain(input), opaque));
        return;
      }
    }
    if (list && collectionCall(node, list, method, args, self)) return;
    const possible = alternatives.get(target);
    if (possible) {
      const outputs = new Set<string>();
      for (const candidate of possible) {
        const fn = sources.get(candidate);
        if (fn && ts.isFunctionLike(fn)) possibly(() => outputs.add(invoke(fn, args, self, node, candidate)));
        else outputs.add(id(node));
      }
      if (outputs.size) {
        results.set(node, choice(node, outputs));
        return;
      }
    }
    const callee = sources.get(target);
    const fn = callee && ts.isFunctionLike(callee) ? callee : calledFunction(node, checker);
    if (fn && 'body' in fn && fn.body && !fn.getSourceFile().isDeclarationFile) {
      results.set(node, invoke(fn, args, list && !ts.isArrowFunction(fn) ? list : self, node, target));
      return;
    }
    // Unknown code can also mutate an object reached through a container or run a stored callback.
    if (tryDepth) possibleThrows++;
    const seen = new Set<string>();
    const expose = (value: string) => {
      for (const alias of variants(value)) {
        if (seen.has(alias)) continue;
        seen.add(alias);
        const callback = sources.get(alias);
        if (callback && ts.isFunctionLike(callback)) possibly(() => invoke(callback, [], self, node, alias));
        else {
          for (const child of fields(alias).values()) expose(child);
          const view = views.get(alias);
          if (view) {
            view.escaped = true;
            setCursors(view, new Set([...view.cursors, closed]));
          }
          if (iterable(alias)) markUncertain(alias);
          for (const [key, child] of maps.get(alias)?.values() ?? []) {
            expose(key);
            expose(child);
          }
          fields(alias).set('*', id(node));
        }
      }
    };
    args.forEach(expose);
    if (list) expose(list);
  };
  // A conditional write adds a possible value. Only a write known to run can discard the old one.
  type Flow = 'stop' | 'throw' | 'break' | ts.LabeledStatement | ts.IterationStatement | 'breakOrThrow' | 'maybe' | 'maybeBreak' | undefined;
  const isBreak = (flow: Flow) => flow === 'break';
  const loopBreak = (flow: Flow, loop: ts.IterationStatement) => {
    if (isBreak(flow)) return true;
    if (typeof flow !== 'object' || !ts.isLabeledStatement(flow)) return false;
    let target: ts.Statement = flow.statement;
    while (ts.isLabeledStatement(target)) target = target.statement;
    return target === loop;
  };
  // Replay only decisions that can change iterator identity, cursors or which
  // completion reaches the next statement. A boolean parameter keeps its
  // value through aliases and negation. Other tests may change on each visit.
  const shortCircuitGuard = (condition: ts.Expression, self: string): string | undefined => {
    const expr = unwrapExpression(condition);
    if (!ts.isBinaryExpression(expr)) return;
    const op = expr.operatorToken.kind;
    if (op !== ts.SyntaxKind.AmpersandAmpersandToken && op !== ts.SyntaxKind.BarBarToken) return;
    const guard = booleanGuard(read(expr.left, self));
    if (guard && !guards.has(guard)) return guard;
    return shortCircuitGuard(expr.left, self);
  };
  const guardKey = (condition: ts.Expression, self: string) => {
    const logical = shortCircuitGuard(condition, self);
    if (logical) return logical;
    const value = booleanGuard(read(condition, self));
    if (value) return value;
    const site = id(condition);
    const count = (guardVisits.get(site) ?? 0) + 1;
    guardVisits.set(site, count);
    return `${site}:guard:${count}`;
  };
  const visit = (node: ts.Node, self: string, returns?: Set<string>): Flow => {
    try {
      return evaluateNode(node, self, returns);
    } catch (error) {
      if (error !== generatorThrow) throw error;
      return 'throw';
    }
  };
  const evaluateNode = (node: ts.Node, self: string, returns?: Set<string>): Flow => {
    if (!returns && node.pos >= evaluationEnd) return;
    if (node === object) {
      reached = true;
      reachedWithoutGuess ||= !optional && !assumedControlFlow && !assumedReceiverArm;
    }
    if (ts.isFunctionLike(node) && (returns || !contains(node, object))) {
      if (ts.isFunctionDeclaration(node) && node.body) scopes[0].set(node, source(node));
      return;
    }
    if (ts.isExpression(node)) {
      results.delete(node);
      accesses.delete(node);
      skipped.delete(node);
    }
    const run = (child: ts.Node) => visit(child, self, returns);
    const sequence = (statements: readonly ts.Statement[]): Flow => {
      let pending: 'maybe' | 'maybeBreak' | undefined;
      for (const [index, statement] of statements.entries()) {
        const before = possibleThrows;
        let flow: Flow;
        if (pending) flow = possibly(() => run(statement));
        else flow = run(statement);
        if (flow && flow !== 'maybe' && flow !== 'maybeBreak') {
          if (!pending) {
            if (flow === 'stop' || flow === 'throw') {
              const next = statements[index + 1];
              if (next && next.pos <= object.pos && object.end <= statements.at(-1)!.end) exclude(node, returns);
            }
            return flow;
          }
          // Earlier paths that break and the remaining path leave the same loop.
          return pending === 'maybeBreak' && flow === 'break' && before === possibleThrows ? 'break' : 'maybe';
        }
        if (flow === 'maybe' || before !== possibleThrows) pending = 'maybe';
        else if (flow === 'maybeBreak') pending ??= flow;
      }
      return pending;
    };
    if (ts.isBlock(node) || ts.isSourceFile(node)) return sequence(node.statements);
    if (ts.isExpressionStatement(node)) return run(node.expression);
    if (ts.isYieldExpression(node)) {
      if (node.expression && run(node.expression) === 'throw') return 'throw';
      // The statement walker evaluates effects but cannot suspend here.
      if (resuming !== undefined) markOpaqueTail(resuming, views.get(resuming)!.buffer.length);
      return 'maybe';
    }
    if (ts.isIfStatement(node) || ts.isConditionalExpression(node)) {
      const yes = ts.isIfStatement(node) ? node.thenStatement : node.whenTrue;
      const no = ts.isIfStatement(node) ? node.elseStatement : node.whenFalse;
      const condition = ts.isIfStatement(node) ? node.expression : node.condition;
      if (run(condition) === 'throw') return 'throw';
      const test = truth(condition, self);
      const guard = test === undefined ? guardKey(condition, self) : undefined;
      const decision = guard === undefined ? test : guards.get(guard);
      const evaluate = (arm: typeof yes | undefined) => {
        if (!arm) return {};
        const flow = run(arm);
        const value = ts.isConditionalExpression(node) && ts.isExpression(arm) && flow !== 'throw' && (returns || arm.end <= evaluationEnd)
          ? read(arm, self) : undefined;
        return { flow, value };
      };
      if (decision !== undefined || (!returns && (contains(yes, object) || (no && contains(no, object))))) {
        assumedReceiverArm ||= decision === undefined;
        const skippedArm = decision ? no : yes;
        if (decision !== undefined && skippedArm) exclude(skippedArm, returns);
        const { flow, value } = evaluate((decision ?? contains(yes, object)) ? yes : no);
        if (ts.isConditionalExpression(node) && value !== undefined) results.set(node, value);
        return flow;
      }
      const before = possibleThrows;
      const yesPath = branch(() => evaluate(yes), guard);
      const noPath = branch(() => evaluate(no), guard);
      // Replay caught callback throws separately so later callbacks only run on the continuing path.
      if (replayCallbackThrows && possibleThrows !== before) callbackThrowGuard ??= guard;
      const { flow: left, value: leftValue } = yesPath.result;
      const { flow: right, value: rightValue } = noPath.result;
      const values = [leftValue, rightValue].filter((value) => value !== undefined);
      if (ts.isConditionalExpression(node) && values.length) {
        const value = choice(node, new Set(values));
        results.set(node, value);
        if (guard && leftValue !== rightValue && alternatives.get(value)?.has('undefined')) conditionalGuards.set(value, guard);
      }
      if (guard && !split && (left !== right || yesPath.exit.size || noPath.exit.size ||
          (leftValue !== rightValue && values.some((value) => variants(value).some((v) => views.has(v)))))) split = guard;
      joinCursors([yesPath.exit, noPath.exit]);
      if (left === right) return left;
      if ([left, right].every((flow) => flow === 'break' || flow === 'throw' || flow === 'breakOrThrow')) {
        return 'breakOrThrow';
      }
      return [left, right].every((flow) => !flow || flow === 'break' || flow === 'maybeBreak') ? 'maybeBreak' : 'maybe';
    }
    if (ts.isLabeledStatement(node)) {
      const flow = run(node.statement);
      return flow === node ? undefined : flow;
    }
    if (ts.isTryStatement(node)) {
      const before = possibleThrows;
      tryDepth++;
      let flow = run(node.tryBlock);
      tryDepth--;
      const handler = node.catchClause?.block;
      if (handler && (flow === 'throw' || possibleThrows !== before)) {
        possibleThrows = before;
        if (flow === 'throw') flow = run(handler);
        else {
          let exits = false;
          possibly(() => { exits = !!run(handler); });
          if (flow || exits) flow = 'maybe';
        }
      }
      return (node.finallyBlock && run(node.finallyBlock)) ?? flow;
    }
    if (ts.isSwitchStatement(node)) {
      if (run(node.expression) === 'throw') return 'throw';
      const clauses = node.caseBlock.clauses;
      const value = literal(node.expression, self);
      const known = value !== undefined && clauses.every((c) => ts.isDefaultClause(c) || literal(c.expression, self) !== undefined);
      if (known) {
        const match = clauses.findIndex((c) => ts.isCaseClause(c) && literal(c.expression, self) === value);
        const first = match >= 0 ? match : clauses.findIndex(ts.isDefaultClause);
        if (first < 0) return;
        const flow = sequence(clauses.slice(first).flatMap((c) => [...c.statements]));
        return isBreak(flow) ? undefined : flow === 'maybeBreak' || flow === 'breakOrThrow' ? 'maybe' : flow;
      }
      let exit = false;
      for (const clause of clauses) {
        possibly(() => {
          const flow = sequence(clause.statements);
          if (flow && !isBreak(flow)) exit = true;
        });
      }
      return exit ? 'maybe' : undefined;
    }
    if ((ts.isPostfixUnaryExpression(node) || ts.isPrefixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.MinusMinusToken || node.operator === ts.SyntaxKind.PlusPlusToken)) {
      if (run(node.operand) === 'throw') return 'throw';
      const previous = read(node.operand, self);
      const op = node.operator === ts.SyntaxKind.PlusPlusToken ? ts.SyntaxKind.PlusToken : ts.SyntaxKind.MinusToken;
      const next = calculate(op, previous, 'number:1') ?? id(node);
      write(node.operand, next, self);
      results.set(node, ts.isPostfixUnaryExpression(node) ? previous : next);
      return;
    }
    if (ts.isDeleteExpression(node)) {
      if (run(node.expression) === 'throw') return 'throw';
      const access = accesses.get(unwrapExpression(node.expression));
      if (!access || (!returns && node.end > evaluationEnd)) return;
      const { owner, key } = access;
      const element = ts.isElementAccessExpression(unwrapExpression(node.expression));
      for (const target of variants(owner)) {
        const maybe = optional || alternatives.has(owner);
        const properties = fields(target);
        if ((views.has(target) && key === 'return') || (arrays.has(target) && key === iteratorKey)) {
          const previous = properties.get(key);
          if (previous === undefined) continue;
          if (maybe) {
            const method = choice(node, new Set([previous, `${target}.${key}`]));
            if (branchGuard && method !== previous) conditionalGuards.set(method, branchGuard);
            properties.set(key, method);
          } else properties.delete(key);
        } else if (arrays.has(target) && element) {
          if (maybe || key === '*') markUncertain(target);
          else properties.delete(key);
        }
      }
      return;
    }
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      // Assignment patterns use their defaults only after reading the corresponding value.
      const pattern = op === ts.SyntaxKind.EqualsToken && ts.isArrayLiteralExpression(unwrapExpression(node.left));
      if (!pattern && run(node.left) === 'throw') return 'throw';
      const test = takesRight(node, self);
      if (test !== null) {
        const right = () => {
          if (run(node.right) === 'throw') return 'throw';
          if (isAssignment(op) && (returns || node.end <= evaluationEnd)) return write(node.left, read(node.right, self), self);
        };
        if (test === undefined) {
          const guard = shortCircuitGuard(node, self);
          const before = possibleThrows;
          const path = branch(right, guard);
          joinCursors([path.exit, new Map()]);
          if (replayCallbackThrows && possibleThrows !== before) callbackThrowGuard ??= guard;
          if (path.exit.size || path.result === 'throw') split ??= guard;
        } else {
          const left = read(node.left, self);
          const flow = test ? right() : undefined;
          if (flow) return flow;
          if (returns || node.end <= evaluationEnd) results.set(node, test ? read(node.right, self) : left);
        }
        return;
      }
      const left = op === ts.SyntaxKind.EqualsToken ? undefined : read(node.left, self);
      if (left !== undefined) results.set(unwrapExpression(node.left), left);
      const entersPattern = pattern && !returns && contains(node.left, object);
      // The RHS is evaluated before the pattern, even when it follows the receiver in source.
      const end = evaluationEnd;
      if (entersPattern) evaluationEnd = node.right.end;
      const flow = run(node.right);
      evaluationEnd = end;
      if (flow === 'throw') return flow;
      if (!returns && !entersPattern && node.end > evaluationEnd) return;
      const right = read(node.right, self);
      const value = left === undefined || op === ts.SyntaxKind.CommaToken ? right : calculate(op, left, right);
      if (isAssignment(op) && write(node.left, value ?? id(node), self, returns) === 'throw') return 'throw';
      if (value !== undefined) results.set(node, value);
      return;
    }
    if (ts.isForOfStatement(node) || ts.isForInStatement(node)) {
      if (run(node.expression) === 'throw') return 'throw';
      const input = read(node.expression, self);
      const list = ts.isForOfStatement(node) ? acquireArrayIterator(input, node, self) : input;
      if (ts.isForOfStatement(node)) checkIteratorAdvance(list);
      const pass = (item: string) => {
        const outer = scopes;
        const caller = frame;
        frame = `${id(node)}:iteration:${++invocation}`;
        try {
          let initializer: Flow;
          if (ts.isVariableDeclarationList(node.initializer)) {
            if (node.initializer.flags & ts.NodeFlags.BlockScoped) scopes = [new Map(), ...scopes];
            initializer = bind(node.initializer.declarations[0], item, self, returns);
          } else initializer = write(node.initializer, item, self, returns);
          return initializer ?? run(node.statement);
        } finally {
          frame = caller;
          scopes = outer;
        }
      };
      if (ts.isForOfStatement(node) && iterable(list)) {
        let mayBreak = false;
        const view = views.get(list);
        const skipped = new Set<number>();
        const values = iterate(list, node);
        let step = values.next();
        while (!step.done) {
          const item = step.value;
          const maybePass: boolean = uncertain(list) || mayBreak;
          const completion: Flow = maybePass ? possibly(() => pass(item)) : pass(item);
          const flow: Flow = completion === node ? undefined : completion;
          if (loopBreak(flow, node) || flow === 'breakOrThrow') {
            closeGenerator(view, node);
            mayBreak ||= flow === 'breakOrThrow';
            break;
          }
          if (flow && flow !== 'maybe' && flow !== 'maybeBreak' && (!maybePass || view?.body)) {
            closeGenerator(view, node);
            return maybePass ? 'maybe' : flow;
          }
          mayBreak ||= !!flow;
          if (mayBreak) {
            // An early exit closes a generator. Collection iterators can resume here.
            if (view && !view.body) {
              for (const cursor of view.cursors) skipped.add(cursor);
            }
            const path = branch(() => values.next());
            joinCursors([path.exit]);
            step = path.result;
          } else step = values.next();
        }
        if (view && skipped.size) setCursors(view, new Set([...view.cursors, ...skipped]));
        return mayBreak ? 'maybe' : undefined;
      }
      let exit = false;
      possibly(() => {
        const flow = pass(id(node));
        if (flow && flow !== node && !loopBreak(flow, node)) exit = true;
      });
      return exit ? 'maybe' : undefined;
    }
    if (ts.isWhileStatement(node) || ts.isForStatement(node)) {
      if (ts.isForStatement(node) && node.initializer && run(node.initializer) === 'throw') return 'throw';
      const condition = ts.isWhileStatement(node) ? node.expression : node.condition;
      if (condition) {
        if (run(condition) === 'throw') return 'throw';
        if (truth(condition, self) === false) return;
      }
      let exit = false;
      possibly(() => {
        const flow = run(node.statement);
        if (flow && flow !== node && !loopBreak(flow, node)) exit = true;
        if (ts.isForStatement(node) && node.incrementor && (!flow || flow === node || flow === 'maybe' || flow === 'maybeBreak')) run(node.incrementor);
      });
      return exit ? 'maybe' : undefined;
    }
    if (ts.isCallExpression(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      if (run(node.expression) === 'throw') return 'throw';
      // A short-circuited chain skips both computed keys and call arguments.
      let skip = ts.isOptionalChain(node) ? skipped.get(node.expression) : undefined;
      if (node.questionDotToken && skip !== 'always') {
        const present = truth(node.expression, self, true);
        if (!present) skip = present === false ? 'always' : 'maybe';
      }
      const evaluate = (): Flow => {
        if (ts.isCallExpression(node)) {
          // Resolve the callee and its receiver before arguments can reassign either.
          const target = read(node.expression, self);
          const access = accesses.get(unwrapExpression(node.expression));
          // A shorter spread shifts later arguments and can leave parameters unset.
          const slots: Set<string>[] = [];
          let lengths = new Set([0]);
          let opaqueFrom: number | undefined;
          let interrupted = false;
          for (const arg of node.arguments) {
            const evaluateArgument = () => run(arg);
            if ((interrupted ? possibly(evaluateArgument) : evaluateArgument()) === 'throw') return 'throw';
            if (!returns && arg.end > evaluationEnd) return;
            const before = possibleThrows;
            const sequences = ts.isSpreadElement(arg)
              ? spreadAlternatives(acquireArrayIterator(read(arg.expression, self), arg, self), arg)
              : [{ values: [read(arg, self)], offsets: [0], prefix: 0, opaqueFrom: undefined }];
            interrupted ||= possibleThrows !== before;
            if (incomplete) return;
            const nextLengths = new Set<number>();
            for (const { values, offsets, prefix, opaqueFrom: start } of sequences) {
              const ambiguous = lengths.size > 1 || sequences.length > 1 || offsets.length > 1;
              for (const length of lengths) {
                if (start !== undefined) opaqueFrom = Math.min(opaqueFrom ?? Infinity, length + start);
                for (const offset of offsets) {
                  if (ambiguous) {
                    remainingSteps -= Math.max(1, values.length - offset);
                    if (remainingSteps < 0) { incomplete = true; return; }
                  }
                  nextLengths.add(length + values.length - offset);
                  for (let i = 0; i < values.length - offset; i++) {
                    (slots[length + i] ??= new Set()).add(values[i < prefix ? i : i + offset]);
                  }
                }
              }
            }
            lengths = nextLengths;
          }
          if (!returns && node.end > evaluationEnd) return;
          const minLength = Math.min(...lengths);
          if (opaqueFrom !== undefined) {
            opaqueArguments.set(node, opaqueFrom);
            for (let i = opaqueFrom; i < slots.length; i++) slots[i].add(`${id(node)}:argument:${i}`);
          } else opaqueArguments.delete(node);
          const args = slots.map((values, i) => choice(node, i < minLength ? values : values.add('undefined')));
          if (lengths.size > 1) variableSpreadLength.add(node);
          else variableSpreadLength.delete(node);
          thrown.delete(node);
          const invokeCall = () => call(node, self, args, target, access);
          if (interrupted) possibly(invokeCall);
          else invokeCall();
          if (thrown.has(node)) return 'throw';
        } else {
          const owner = read(node.expression, self);
          if (ts.isElementAccessExpression(node) && run(node.argumentExpression) === 'throw') return 'throw';
          if (!returns && node.end > evaluationEnd) return;
          const key = ts.isPropertyAccessExpression(node) ? node.name.text : elementKey(node.argumentExpression, self);
          accesses.set(node, { owner, key });
          thrown.delete(node);
          if (!(ts.isBinaryExpression(node.parent) && node.parent.left === node && node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) &&
              !ts.isDeleteExpression(node.parent)) results.set(node, readField(owner, key, node, self));
          if (thrown.has(node)) return 'throw';
        }
      };
      if (!skip) return evaluate();
      skipped.set(node, skip);
      if (skip === 'maybe') possibly(evaluate);
      results.set(node, skip === 'always' ? 'undefined' : choice(node, new Set(['undefined', read(node, self)])));
      return;
    }
    if (ts.isArrayLiteralExpression(node)) {
      // Finish each spread before a later element can mutate its source.
      const inside = !!returns || node.end <= evaluationEnd;
      const values: string[] = [];
      let maySkip = false;
      let tail: number | undefined;
      let opaqueFrom = Infinity;
      let unstableFrom = Infinity;
      let interrupted = false;
      for (const element of node.elements) {
        const evaluateElement = () => run(element);
        if ((interrupted ? possibly(evaluateElement) : evaluateElement()) === 'throw') return 'throw';
        if (!returns && element.end > evaluationEnd) break;
        if (ts.isSpreadElement(element)) {
          const before = possibleThrows;
          const input = acquireArrayIterator(read(element.expression, self), element, self);
          interrupted ||= possibleThrows !== before;
          const owners = variants(input);
          if (owners.length > 1 && owners.some((owner) => views.has(owner)) && owners.every(iterable)) {
            const sequences = spreadAlternatives(input, element);
            if (incomplete) return;
            if (inside) {
              for (const sequence of sequences) {
                if (sequence.opaqueFrom !== undefined) opaqueFrom = Math.min(opaqueFrom, values.length + sequence.opaqueFrom);
              }
              const length = Math.max(...sequences.map(({ values }) => values.length));
              const minLength = Math.min(...sequences.map(({ values, offsets }) => values.length - offsets.at(-1)!));
              if (minLength < length) {
                const start = values.length + minLength;
                unstableFrom = Math.min(unstableFrom, start);
                const array = source(node);
                if (element === node.elements.at(-1) && !maySkip && !uncertainCollections.has(array)) tail = start;
                markUncertain(array, start);
              }
              for (let i = 0; i < length; i++) {
                const slot = new Set(sequences.flatMap(({ values }) => i < values.length ? [values[i]] : []));
                values.push(choice(element, slot));
              }
            }
            continue;
          }
          const view = views.get(input);
          const beforeAdvance = possibleThrows;
          checkIteratorAdvance(input);
          interrupted ||= possibleThrows !== beforeAdvance;
          const cursors = view?.cursors;
          const start = values.length;
          const exactTail = inside && element === node.elements.at(-1) && !maySkip &&
            !uncertainCollections.has(source(node)) && view && arrays.has(view.owner) && !uncertain(view.owner);
          // Some cursors can finish before others, even though all are closed after the spread.
          const onShorter = inside ? () => {
            markUncertain(source(node), values.length);
            if (exactTail) tail ??= values.length;
          } : undefined;
          for (const value of iterate(input, element, undefined, onShorter)) if (inside) values.push(value);
          const opaque = opaqueIteration(input, cursors);
          if (opaque !== undefined) opaqueFrom = Math.min(opaqueFrom, start + opaque);
          else if (uncertain(input)) unstableFrom = Math.min(unstableFrom, start + (view ? 0 : stablePrefix(input)));
          maySkip ||= uncertain(input);
        } else if (inside) {
          if (ts.isOmittedExpression(element)) values.length++;
          else values.push(read(element, self));
        }
      }
      if (inside) {
        const array = arrayValue(node, values, false, opaqueFrom < Infinity ? Math.min(opaqueFrom, unstableFrom) : undefined);
        if (opaqueFrom === Infinity && unstableFrom < Infinity) markUncertain(array, unstableFrom);
        if (opaqueFrom === Infinity && tail !== undefined) optionalArrayTail.set(array, tail);
      }
      return;
    }
    // A write inside a binding default observes the declaration's later source initializer first.
    if (!returns && ts.isVariableDeclaration(node) && ts.isArrayBindingPattern(node.name) && node.initializer && contains(node.name, object)) {
      const end = evaluationEnd;
      evaluationEnd = node.initializer.end;
      const flow = run(node.initializer);
      evaluationEnd = end;
      if (flow === 'throw') return flow;
      return bind(node, read(node.initializer, self), self);
    }
    // The binding pattern evaluates its defaults after the declaration's initializer.
    if (ts.isArrayBindingPattern(node)) return;
    if (ts.forEachChild(node, (child) => run(child) === 'throw' || undefined)) return 'throw';
    if (!returns && node.end > evaluationEnd) return;
    // A caller that does not await this promise can reach its next write before the callback resumes.
    if (detached && ts.isAwaitExpression(node)) optional = true;
    if (ts.isObjectLiteralExpression(node)) {
      const owner = fields(source(node));
      for (const p of node.properties) {
        if (ts.isSpreadAssignment(p)) {
          copyFields(id(node), read(p.expression, self), p, self);
        } else if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
          owner.set(propertyKey(p.name), read(ts.isPropertyAssignment(p) ? p.initializer : p.name, self));
        }
      }
    } else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && ['Set', 'Map', 'WeakMap'].includes(node.expression.text)) {
      const owner = source(node);
      const entries = new Map<string, MapEntry>();
      maps.set(owner, entries);
      if (node.expression.text === 'Set') sets.add(owner);
      const arg = node.arguments?.[0];
      if (arg) {
        const input = acquireArrayIterator(read(arg, self), node, self);
        checkIteratorAdvance(input);
        const view = views.get(input);
        const cursors = view?.cursors;
        const canIterate = input !== 'undefined' && primitive(input) !== null;
        const opaque = canIterate ? opaqueIteration(input, cursors) : undefined;
        if (uncertain(input)) mapsWithUncertainInput.add(owner);
        const backing = view?.owner ?? input;
        const start = view?.cursors.values().next().value ?? 0;
        const limit = view?.escaped || (cursors?.size ?? 0) > 1 ? 0 : opaque ?? Infinity;
        let index = 0;
        let prefix = 0;
        let knownPrefixKeys = true;
        for (const item of iterate(input, node)) {
          const stable = Math.min(limit, Math.min(stablePrefix(backing), optionalArrayTail.get(backing) ?? Infinity) - start);
          const maybe = index++ >= stable;
          const [key, value] = sets.has(owner) ? [item, item] : items(item, node);
          if (key && value) {
            // Only definite, distinct insertions contribute to the prefix before an opaque tail.
            if (!maybe && (prefix === 0 || knownPrefixKeys)) {
              knownPrefixKeys &&= knownMapKey(key);
              if ((!prefix || knownPrefixKeys) && !entries.has(mapKey(key))) prefix++;
            }
            setMapEntry(owner, entries, key, value, node, maybe);
          }
        }
        if (canIterate && (opaque !== undefined || opaqueIteration(input, cursors) !== undefined)) {
          if (!sets.has(owner)) {
            for (const entry of entries.values()) entry[1] = choice(node, new Set([entry[1], `${id(node)}:value`]));
          }
          markOpaqueTail(owner, prefix);
        }
      }
    } else if (ts.isVariableDeclaration(node)) {
      return bind(node, node.initializer ? read(node.initializer, self) : 'undefined', self, returns);
    } else if (ts.isReturnStatement(node)) {
      returns?.add(node.expression ? read(node.expression, self) : 'undefined');
      return 'stop';
    } else if (ts.isThrowStatement(node)) {
      possibleThrows++;
      return 'throw';
    } else if (ts.isBreakStatement(node)) {
      if (!node.label) return 'break';
      for (let parent = node.parent; parent; parent = parent.parent) {
        if (ts.isLabeledStatement(parent) && parent.label.text === node.label.text) return parent;
      }
      return 'break';
    } else if (ts.isContinueStatement(node)) {
      for (let parent = node.parent; parent; parent = parent.parent) {
        if (node.label) {
          if (!ts.isLabeledStatement(parent) || parent.label.text !== node.label.text) continue;
          let target = parent.statement;
          while (ts.isLabeledStatement(target)) target = target.statement;
          return ts.isIterationStatement(target, false) ? target : 'maybe';
        }
        if (ts.isIterationStatement(parent, false)) return parent;
      }
      return 'maybe';
    }
  };
  visit(scope, 'this');
  const value = reached && !incomplete ? read(object, 'this') : undefined;
  const access = object.parent;
  if (ts.isPropertyAccessExpression(access) && access.expression === object && access.questionDotToken &&
      (value === 'undefined' || (value !== undefined && primitive(value) === null))) {
    exclude(object);
    reached = reachedWithoutGuess = false;
  }
  return { reached, reachedWithoutGuess, excluded, incomplete, remainingSteps,
    split: callbackThrowGuard ?? iteratorMethodGuard ?? (views.size ? split : undefined) ?? mapLookupGuard, value };
}

/** Writes through one transaction object commit together, also in a helper that receives it. */
function transactionObjectRegion(object: ts.Expression | undefined, checker: ts.TypeChecker): string | null {
  if (!object) return null;
  const type = checker.getTypeAtLocation(object);
  const names = ['DurableObjectTransaction'];
  return typeNameIncludes(checker, type, names) || type.getProperties().some((p) => isDeclaredIn(p, names)) ? `transaction:${identityOf(object, checker)}` : null;
}

/** `x.size` runs the getter, `x.size = 1` the setter and `x.size += 1` both. */
function usedClassAccessors(node: ts.PropertyAccessExpression, checker: ts.TypeChecker): ts.AccessorDeclaration[] {
  const accessors = checker.getSymbolAtLocation(node.name)?.declarations?.filter(ts.isAccessor) ?? [];
  const operator = ts.isBinaryExpression(node.parent) && node.parent.left === node ? node.parent.operatorToken.kind : ts.SyntaxKind.Unknown;
  const sets = isAssignment(operator);
  return accessors.filter((a) => ts.isClassLike(a.parent) && (ts.isSetAccessor(a) ? sets : operator !== ts.SyntaxKind.EqualsToken));
}

function implementationOf(decl: ts.FunctionDeclaration | ts.MethodDeclaration, checker: ts.TypeChecker) {
  if (decl.body) return decl;
  if (!decl.name) return undefined;
  return checker.getSymbolAtLocation(decl.name)?.declarations?.find(
    (d): d is ts.FunctionDeclaration | ts.MethodDeclaration => (ts.isFunctionDeclaration(d) || ts.isMethodDeclaration(d)) && !!d.body,
  );
}

/** Every function that a name can refer to, also through `const save = saveOne`, `f ? one : two`, a later assignment or `{ save: saveOne }`. */
function namedFunctions(value: ts.Expression, checker: ts.TypeChecker, seen: Seen = new Set()): ts.SignatureDeclaration[] {
  const name = unwrapExpression(value);
  const all = (values: ReadonlyArray<ts.Expression | null>, scope = seen) => [...new Set(values.flatMap((v) => (v ? namedFunctions(v, checker, scope) : [])))];
  if (ts.isConditionalExpression(name)) return all([name.whenTrue, name.whenFalse]);
  if (ts.isBinaryExpression(name) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(name.operatorToken.kind)) return all([name.left, name.right]);
  if (!ts.isIdentifier(name) && !ts.isPropertyAccessExpression(name)) return seen.size > 0 && (ts.isArrowFunction(name) || ts.isFunctionExpression(name)) ? [name] : [];
  const decl = declarationOf(ts.isIdentifier(name) ? name : name.name, checker);
  if (!decl || seen.has(decl)) return [];
  if (ts.isFunctionDeclaration(decl) || ts.isMethodDeclaration(decl)) {
    const body = implementationOf(decl, checker);
    return body ? [body] : [];
  }
  return all(possibleValues(decl, checker), new Set(seen).add(decl));
}

/** The call starts work that goes on after it returns, whether or not the caller awaits it there. */
function returnsPromise(node: ts.Node, decl: ts.Node, checker: ts.TypeChecker): boolean {
  const isPromise = (type: ts.Type): boolean => (type.isUnion() ? type.types.some(isPromise) : !!checker.getPropertyOfType(type, 'then'));
  if (ts.isCallExpression(node) || ts.isAccessor(decl)) return isPromise(checker.getTypeAtLocation(node));
  const signature = ts.isFunctionLike(decl) ? checker.getSignatureFromDeclaration(decl) : undefined;
  return !!signature && isPromise(checker.getReturnTypeOfSignature(signature));
}

/** A point where a function stops for other work: an `await`, a `yield` or a pass of `for await`. Synchronous writes commit together only until then. */
type Pause = { at: number; fn: ts.Node; node: ts.Node };

function pausesIn(boundary: ts.Node): Pause[] {
  const found: Pause[] = [];
  const visit = (n: ts.Node, fn: ts.Node): void => {
    if (ts.isAwaitExpression(n) || ts.isYieldExpression(n)) found.push({ at: n.end, fn, node: n });
    if (ts.isForOfStatement(n) && n.awaitModifier) found.push({ at: n.expression.end, fn, node: n }, { at: n.end, fn, node: n });
    ts.forEachChild(n, (child) => visit(child, ts.isFunctionLike(n) ? n : fn));
  };
  visit(boundary, boundary);
  return found;
}

const contains = (outer: ts.Node, inner: ts.Node): boolean => outer.pos <= inner.pos && inner.end <= outer.end;

const isAssigned = (node: ts.Node) => ts.isBinaryExpression(node.parent) && node.parent.left === node && isAssignment(node.parent.operatorToken.kind);

/** A call runs after its arguments, so at its end. A setter runs after the value that it receives. */
function runsAt(node: ts.Node): number {
  return isAssigned(node) ? node.parent.end + 0.5 : node.end;
}

/** Every place in the target files that names a variable, parameter, property or function. */
type Uses = ReadonlyMap<ts.Node, ts.Expression[]>;

function collectUses(files: ts.SourceFile[], checker: ts.TypeChecker): Uses {
  const uses = new Map<ts.Node, ts.Expression[]>();
  const visit = (node: ts.Node): void => {
    ts.forEachChild(node, visit);
    if (!ts.isIdentifier(node) || ('name' in node.parent && node.parent.name === node && !ts.isPropertyAccessExpression(node.parent) && !ts.isShorthandPropertyAssignment(node.parent))) return;
    const decl = declarationOf(node, checker);
    const use = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : node;
    const known = decl && uses.get(decl);
    if (known) known.push(use);
    else if (decl) uses.set(decl, [use]);
  };
  files.forEach(visit);
  return uses;
}

/** The value is only tested, as in `if (save)`, `save && save()` or `typeof save`. */
function isOnlyTested(use: ts.Expression): boolean {
  const { parent } = use;
  if (ts.isBinaryExpression(parent)) {
    const kind = parent.operatorToken.kind;
    return (kind === ts.SyntaxKind.AmpersandAmpersandToken && parent.left === use) || (kind >= ts.SyntaxKind.EqualsEqualsToken && kind <= ts.SyntaxKind.ExclamationEqualsEqualsToken);
  }
  return ts.isPrefixUnaryExpression(parent) || ts.isTypeOfExpression(parent) || ts.isConditionalExpression(parent) || ts.isExpressionStatement(parent) || (ts.isStatement(parent) && 'expression' in parent && !ts.isReturnStatement(parent) && !ts.isForOfStatement(parent));
}

/** Follows a value through names, aliases, properties, `??` and `? :` to the expressions that really use it. */
function endUses(value: ts.Expression, uses: Uses, checker: ts.TypeChecker, seen: Seen = new Set()): ts.Expression[] {
  let cur = value;
  for (let up = cur.parent; ts.isExpression(up); up = cur.parent) {
    const isOperand =
      ts.isBinaryExpression(up) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(up.operatorToken.kind) && !isOnlyTested(cur);
    if (!isOperand && !ts.isAwaitExpression(up) && unwrapExpression(up) !== unwrapExpression(cur) && !(ts.isConditionalExpression(up) && up.condition !== cur)) break;
    cur = up;
  }
  const { parent } = cur;
  const assigned = ts.isBinaryExpression(parent) && isAssignment(parent.operatorToken.kind) && parent.right === cur ? unwrapExpression(parent.left) : null;
  const isInitializer = isAlias(parent) && (ts.isShorthandPropertyAssignment(parent) || (parent as ts.VariableDeclaration).initializer === cur);
  const holder = assigned ? declarationOf(ts.isPropertyAccessExpression(assigned) ? assigned.name : assigned, checker) : isInitializer ? parent : null;
  if (!holder || (ts.isVariableDeclaration(holder) && !ts.isIdentifier(holder.name))) return [cur];
  if (seen.has(holder)) return [];
  const next = new Set(seen).add(holder);
  const object = ts.isObjectLiteralExpression(parent.parent) ? parent.parent : null;
  // `const queue: Queue = { save }` names the property of the type.
  const typed = object && ts.isObjectLiteralElementLike(parent) ? checker.getContextualType(object)?.getProperty(parent.name!.getText())?.valueDeclaration : undefined;
  const found = [holder, typed].flatMap((decl) => (decl && uses.get(decl)) ?? []).filter((use) => !isAssigned(use)).flatMap((use) => endUses(use, uses, checker, next));
  // An object can take its property to places that we do not see, unless only its properties are used.
  const isSeen = ts.isVariableDeclaration(holder) || ts.isParameter(holder) || (object && endUses(object, uses, checker, next).every((use) => ts.isPropertyAccessExpression(use.parent)));
  return isSeen ? found : [cur, ...found];
}

/** The parameter that receives an argument, if we can read the function. */
function parameterFor(call: ts.CallExpression, arg: ts.Expression, checker: ts.TypeChecker): ts.ParameterDeclaration | null {
  const index = call.arguments.indexOf(arg);
  const params = calledFunction(call, checker)?.parameters.filter((p): p is ts.ParameterDeclaration => ts.isParameter(p) && p.name.getText() !== 'this');
  const param = params?.[index];
  return param && ts.isIdentifier(param.name) && !param.dotDotDotToken && !call.arguments.slice(0, index).some(ts.isSpreadElement) ? param : null;
}

/** The call runs this callback before it returns, and does not keep it for later. */
function runsAtOnce(call: ts.CallExpression, callback: ts.Expression, uses: Uses, checker: ts.TypeChecker, seen: Seen = new Set()): boolean {
  const param = parameterFor(call, callback, checker);
  if (param && seen.has(param)) return true;
  const named = param && uses.get(param);
  if (param && named) {
    const fn = param.parent;
    const next = new Set(seen).add(param);
    return (
      pausesIn(fn).length === 0 &&
      named.flatMap((use) => endUses(use, uses, checker, next)).every((use) => {
        const { parent } = use;
        if (isOnlyTested(use)) return true;
        if (!ts.isCallExpression(parent) || runningFunction(use, fn) !== fn) return false;
        return parent.expression === use || runsAtOnce(parent, use, uses, checker, next);
      })
    );
  }
  const name = calledName(call);
  if (['then', 'catch', 'finally'].includes(name)) return false;
  if (isInlineCallback(call, callback)) return true;
  // `list.reduce(save)` takes a function and runs it. `list.push(save)` takes any value and keeps it.
  const decl = checker.getResolvedSignature(call)?.declaration;
  const declared = decl?.parameters[call.arguments.indexOf(callback)];
  return !!decl && !!declared && ts.isParameter(declared) && !!declared.type && ts.isFunctionTypeNode(declared.type) && /\/typescript\/lib\/lib\.[^/]+\.d\.ts$/.test(decl.getSourceFile().fileName);
}

/** When a node can run in `scope`: at one point, or at any time from there on. `at` is the code in `scope` that starts it. */
type Run = { at: ts.Node; from: number; to: number };

/** The body of a local function runs where the function is used, not where it is written. One that is kept, returned or handed on can run at any later time. */
function runsIn(node: ts.Node, scope: ts.Node, uses: Uses, checker: ts.TypeChecker, seen: Seen = new Set()): Run[] {
  let fn = node.parent;
  while (fn !== scope && contains(scope, fn) && !ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) fn = fn.parent;
  if (fn === scope || !contains(scope, fn)) return [{ at: node, from: runsAt(node), to: runsAt(node) }];
  if (seen.has(fn)) return [];
  const next = new Set(seen).add(fn);
  return endUses(fn as ts.Expression, uses, checker)
    .filter((use) => contains(scope, use))
    .flatMap((use) => {
      const { parent } = use;
      const method = ts.isPropertyAccessExpression(parent) ? parent.name.text : null; // `save.call(...)`, but not `save.length`
      if (method && ts.isCallExpression(parent.parent) && ['call', 'apply'].includes(method)) return runsIn(parent.parent, scope, uses, checker, next);
      if (isOnlyTested(use) || (method && method !== 'bind')) return [];
      const isNow =
        (ts.isCallExpression(parent) && (parent.expression === use || runsAtOnce(parent, use, uses, checker))) || (ts.isNewExpression(parent) && parent.expression.getText() === 'Promise');
      return isNow ? runsIn(parent, scope, uses, checker, next) : runsIn(use, scope, uses, checker, next).map((run) => ({ ...run, to: Infinity }));
    });
}

/** A pause can fall between two writes, in the order in which they run. A pause in a function that holds neither does not count. */
function pauseBetween(a: ts.Node, b: ts.Node, pauses: Pause[], uses: Uses, checker: ts.TypeChecker): boolean {
  return pauses.some(({ at, fn }) => {
    const [holdsA, holdsB] = [contains(fn, a), contains(fn, b)];
    // One write runs after a pause in its own function. The other one is outside, so it does not wait.
    if (holdsA !== holdsB) return runsIn(holdsA ? a : b, fn, uses, checker).some((run) => at < run.to);
    if (!holdsA) return false;
    const [runsA, runsB] = [runsIn(a, fn, uses, checker), runsIn(b, fn, uses, checker)];
    const isBetween = (x: Run, y: Run) => ((x.from <= at && at < y.to) || (y.from <= at && at < x.to)) && !areMutuallyExclusive(x.at, y.at, fn);
    // A write that a local function repeats is compared with its other runs.
    return runsA.some((x, i) => runsB.some((y, j) => (a !== b || i !== j) && isBetween(x, y)));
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

function isReducer(call: ts.CallExpression, child: ts.Node): boolean {
  const name = calledName(call);
  return (name === 'reduce' || name === 'reduceRight') && call.arguments[0] === child;
}

function isInlineCallback(call: ts.CallExpression, child: ts.Node): boolean {
  return call.expression !== child && (INLINE_CALLBACK_WRAPPERS.has(calledName(call)) || isReducer(call, child));
}

function repeatsCallback(call: ts.CallExpression, child: ts.Node): boolean {
  const name = calledName(call);
  return name === 'map' || name === 'forEach' || name === 'flatMap' || isReducer(call, child);
}

function isInsideLoop(node: ts.Node, boundary: ts.Node): boolean {
  let child = node;
  let cur: ts.Node | undefined = node.parent;
  while (cur && cur !== boundary) {
    if (ts.isForStatement(cur) || ts.isForOfStatement(cur) || ts.isForInStatement(cur) || ts.isWhileStatement(cur) || ts.isDoStatement(cur)) {
      return true;
    }
    if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
      if (repeatsCallback(cur, child)) return true;
    }
    child = cur;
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
      if (repeatsCallback(cur, prev)) found ||= suspends;
    }
  }
  return found;
}

function calledName(call: ts.CallExpression): string {
  const expr = call.expression;
  return ts.isPropertyAccessExpression(expr) ? expr.name.text : ts.isIdentifier(expr) ? expr.text : '';
}

function statementAlwaysExits(stmt: ts.Statement, inSwitch = false): boolean {
  if (inSwitch && (ts.isBreakStatement(stmt) || ts.isContinueStatement(stmt))) return true;
  if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) return true;
  if (ts.isBlock(stmt)) {
    return stmt.statements.some((s) => statementAlwaysExits(s, inSwitch));
  }
  if (ts.isIfStatement(stmt) && stmt.elseStatement) {
    return statementAlwaysExits(stmt.thenStatement, inSwitch) && statementAlwaysExits(stmt.elseStatement, inSwitch);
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
        const first = cur.clauses.indexOf(branchA);
        const second = cur.clauses.indexOf(branchB);
        return cur.clauses.slice(Math.min(first, second), Math.max(first, second))
          .some((clause) => clause.statements.some((stmt) => statementAlwaysExits(stmt, true)));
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

/** The function is not the current one, and not every use of it is a call or a callback that counts as one. */
function isRunElsewhere(fn: ts.Node | undefined, current: ts.Node | undefined, uses: Uses): boolean {
  if (!fn || fn === current || ts.isClassLike(fn.parent)) return false;
  const found = uses.get(ts.isVariableDeclaration(fn.parent) ? fn.parent : fn) ?? [];
  return found.length === 0 || found.some((use) => !ts.isCallExpression(use.parent) || (use.parent.expression !== use && !isInlineCallback(use.parent, use)));
}

/** The calls on an upload handle that write, wherever the handle goes, and whether other code receives it. */
function uploadCalls(handle: ts.Expression, uses: Uses, checker: ts.TypeChecker, seen: Seen = new Set()): { writes: ts.CallExpression[]; handedOn: boolean } {
  const found = { writes: [] as ts.CallExpression[], handedOn: false };
  const follow = (values: ts.Expression[], source: ts.Node) => {
    if (seen.has(source)) return;
    for (const value of values) {
      const next = uploadCalls(value, uses, checker, new Set(seen).add(source));
      found.writes.push(...next.writes);
      found.handedOn ||= next.handedOn;
    }
  };
  for (const use of endUses(handle, uses, checker)) {
    const { parent } = use;
    // `await invoke(finish)`: a function that uses the handle goes to a helper, so its write is not a step here.
    found.handedOn ||= isRunElsewhere(enclosingNamedFunction(use)?.node, enclosingNamedFunction(handle)?.node, uses);
    if (isOnlyTested(use) || (ts.isBinaryExpression(parent) && parent.right === use) || ts.isPropertyDeclaration(parent)) continue;
    if (ts.isPropertyAccessExpression(parent)) {
      if (!R2_MULTIPART_METHODS.has(parent.name.text)) continue;
      if (ts.isCallExpression(parent.parent) && parent.parent.expression === parent) found.writes.push(parent.parent);
      else found.handedOn = true;
    } else if (ts.isCallExpression(parent)) {
      const param = parameterFor(parent, use, checker);
      if (param && uses.has(param)) follow(uses.get(param)!, param);
      else found.handedOn = true;
    } else if (ts.isReturnStatement(parent) || ts.isArrowFunction(parent)) {
      const fn = ts.findAncestor(use, ts.isFunctionLike)!;
      const callers = uses.get(ts.isVariableDeclaration(fn.parent) || ts.isPropertyDeclaration(fn.parent) ? fn.parent : fn) ?? [];
      follow(callers.map((c) => c.parent).filter(ts.isCallExpression), fn);
    } else {
      found.handedOn = true;
    }
  }
  return found;
}

/** Every write through an upload handle that the target files open, also behind a type that hides its name. */
type Uploads = { writes: ReadonlySet<ts.Node>; unseen: ReadonlySet<ts.Node> };

function collectUploads(files: ts.SourceFile[], uses: Uses, checker: ts.TypeChecker): Uploads {
  const writes = new Set<ts.Node>();
  const unseen = new Set<ts.Node>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ['createMultipartUpload', 'resumeMultipartUpload'].includes(calledName(node))) {
      const calls = uploadCalls(node, uses, checker);
      calls.writes.forEach((call) => writes.add(call));
      if (calls.handedOn || calls.writes.length === 0) unseen.add(node);
    }
    ts.forEachChild(node, visit);
  };
  files.forEach(visit);
  return { writes, unseen };
}

function classifyWriteCall(
  call: ts.CallExpression,
  checker: ts.TypeChecker,
  relFile: string,
  boundary: ts.Node,
  passed: PassedTexts,
  uploads: Uploads,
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

  // A store in a collection's type arguments does not own the collection's delete method.
  if (method === 'delete' && !recvType.isUnionOrIntersection()) {
    const declarations = checker.getSymbolAtLocation(expr.name)?.declarations;
    if (declarations?.length && declarations.every((decl) =>
      decl.getSourceFile().hasNoDefaultLib && ts.isInterfaceDeclaration(decl.parent) &&
      ['Map', 'Set', 'WeakMap', 'WeakSet'].includes(decl.parent.name.text)
    )) return null;
  }

  // 2. DO KV & Alarms: DurableObjectStorage, the object passed to storage.transaction(), and synchronous storage.kv
  if (DO_SYNC_KV_METHODS.has(method) && isMemberOf(expr, checker, ['SyncKvStorage'])) {
    return { store: 'do_sync_kv', operation: `storage.kv.${method}` };
  }
  if (isMemberOf(expr, checker, ['DurableObjectStorage', 'DurableObjectTransaction'])) {
    if (DO_KV_METHODS.has(method)) return { store: 'do_kv', operation: `storage.${method}` };
    if (DO_ALARM_METHODS.has(method)) return { store: 'do_alarm', operation: `storage.${method}` };
  }

  // 3. R2: R2MultipartUpload and R2Bucket. `resumeMultipartUpload` only returns a handle, so the calls on it are the writes.
  // A handle that goes to code that we cannot read counts as one.
  if (R2_MULTIPART_METHODS.has(method) && (uploads.writes.has(call) || isMemberOf(expr, checker, ['R2MultipartUpload']))) {
    return { store: 'r2', operation: `r2.multipart.${method}` };
  }
  if ((R2_WRITE_METHODS.has(method) || (method === 'resumeMultipartUpload' && uploads.unseen.has(call))) && (typeNameIncludes(checker, recvType, ['R2Bucket', 'Bucket']) || hasPropertyNames(recvType, ['put', 'get']))) {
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

function memberFunctions(node: ts.Node, checker: ts.TypeChecker): ts.SignatureDeclaration[] {
  if (ts.isMethodDeclaration(node)) return node.body ? [node] : [];
  if (ts.isGetAccessor(node) && node.body) {
    const functions: ts.SignatureDeclaration[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isFunctionLike(n)) return;
      if (ts.isReturnStatement(n) && n.expression) functions.push(...namedFunctions(n.expression, checker, new Set([node])));
      ts.forEachChild(n, visit);
    };
    visit(node.body);
    return functions;
  }
  if (ts.isShorthandPropertyAssignment(node)) return namedFunctions(node.name, checker);
  if (!(ts.isPropertyAssignment(node) || ts.isPropertyDeclaration(node)) || !node.initializer) return [];
  return namedFunctions(node.initializer, checker, new Set([node]));
}

/** The body that a call runs, also when the call resolves to an overload or a member of an object. */
function calledFunction(call: ts.CallExpression, checker: ts.TypeChecker): ts.SignatureDeclaration | null {
  const decl = checker.getResolvedSignature(call)?.declaration;
  if (!decl || !ts.isFunctionLike(decl)) return null;
  if (ts.isFunctionDeclaration(decl) || ts.isMethodDeclaration(decl)) return implementationOf(decl, checker) ?? null;
  return 'body' in decl && decl.body ? decl : (namedFunctions(call.expression, checker)[0] ?? null);
}

/** An uninstantiated Writer<T> can implement Saver<string> when T can be string. */
function fitsReceiver(owner: ts.Type, receiver: ts.Type, checker: ts.TypeChecker): boolean {
  if (checker.isTypeAssignableTo(owner, receiver)) return true;
  const decl = owner.getSymbol()?.valueDeclaration;
  if (!decl || !ts.isClassLike(decl) || !decl.typeParameters || !receiver.getSymbol()) return false;
  if (!(receiver.flags & ts.TypeFlags.Object) || !((receiver as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference)) return false;
  const args = checker.getTypeArguments(receiver as ts.TypeReference);
  return !!decl.heritageClauses?.some((clause) => clause.types.some((base) => {
    if (checker.getTypeAtLocation(base).getSymbol() !== receiver.getSymbol() || base.typeArguments?.length !== args.length) return false;
    return base.typeArguments.every((param, i) => {
      const type = checker.getTypeAtLocation(param);
      if (!(type.flags & ts.TypeFlags.TypeParameter)) return checker.isTypeAssignableTo(type, args[i]);
      const constraint = checker.getBaseConstraintOfType(type);
      return !constraint || checker.isTypeAssignableTo(args[i], constraint);
    });
  }));
}

/** SQL arguments and writing calls must reach the same possible implementations. */
function collectCalls(files: ts.SourceFile[], checker: ts.TypeChecker, uses: Uses) {
  const implementations = new Map<ts.CallExpression, ts.SignatureDeclaration[]>();
  const members = new Map<string, Array<{ fn: ts.SignatureDeclaration; owner: ts.Type }>>();
  const passedArgs: Array<{ param: ts.ParameterDeclaration; arg: ts.Expression | null | undefined }> = [];
  const pass = (fn: ts.SignatureDeclaration, args: ReadonlyArray<ts.Expression> | null) => {
    const spread = args?.findIndex(ts.isSpreadElement) ?? -1;
    const params = fn.parameters.filter((p): p is ts.ParameterDeclaration => ts.isParameter(p) && p.name.getText() !== 'this');
    params.forEach((param, i) => {
      passedArgs.push({ param, arg: !args || param.dotDotDotToken || (spread >= 0 && i >= spread) ? null : args[i] });
    });
  };
  const visit = (node: ts.Node, step: (n: ts.Node) => void): void => {
    step(node);
    ts.forEachChild(node, (child) => visit(child, step));
  };
  const register = (name: string, owner: ts.Node, functions: ts.SignatureDeclaration[]) => {
    if (!functions.length) return;
    const entries = members.get(name) ?? [];
    const type = checker.getTypeAtLocation(owner);
    for (const fn of functions) entries.push({ fn, owner: type });
    members.set(name, entries);
  };
  const passedAsValue = (use: ts.Expression, seen: Seen = new Set()): boolean => {
    const parent = use.parent;
    if (ts.isNewExpression(parent) && parent.expression === use) return false;
    if (ts.isPropertyAccessExpression(parent) || ts.isTypeNode(parent) || seen.has(use)) return false;
    if (ts.isVariableDeclaration(parent) && !parent.type) {
      return !!uses.get(parent)?.some((ref) => passedAsValue(ref, new Set(seen).add(use)));
    }
    return true;
  };
  const addMember = (node: ts.Node, owner: ts.Node) => {
    const functions = memberFunctions(node, checker);
    if (!functions.length) return;
    const member = (node as ts.NamedDeclaration).name;
    if (!member) return;
    const name = checker.getSymbolAtLocation(member)?.getName() ?? member.getText().replace(/^['"]|['"]$/g, '');
    if (!name) return;
    if (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword)) {
      // Static members belong to the constructor. It can itself be passed as the interface value.
      const value = uses.get(owner)?.find((use) => passedAsValue(use));
      if (value) register(name, value, functions);
    } else register(name, owner, functions);
  };
  for (const file of files) {
    visit(file, (node) => {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left)) {
        register(node.left.name.text, node.left.expression, namedFunctions(node.right, checker, new Set([node])));
      }
      addMember(node, node.parent);
      const derived = ts.isClassLike(node) && node.heritageClauses;
      const spread = ts.isObjectLiteralExpression(node) && node.properties.some(ts.isSpreadAssignment);
      if (!derived && !spread) return;
      // A subclass or a spread can supply the other members needed to satisfy the interface.
      for (const property of checker.getTypeAtLocation(node).getProperties()) {
        for (const decl of property.declarations ?? []) {
          if (decl.parent !== node && files.includes(decl.getSourceFile())) addMember(decl, node);
        }
      }
    });
  }
  for (const file of files) {
    visit(file, (node) => {
      if (ts.isCallExpression(node)) {
        const decl = checker.getResolvedSignature(node)?.declaration;
        if (!decl || !ts.isFunctionLike(decl) || !files.includes(decl.getSourceFile())) return;
        const fn = calledFunction(node, checker);
        if (fn) pass(fn, node.arguments);
        if (!ts.isPropertyAccessExpression(node.expression)) return;
        if (fn && !ts.isClassLike(fn.parent) && !ts.isPropertyDeclaration(fn.parent)) return;
        if (node.expression.expression.kind === ts.SyntaxKind.SuperKeyword) return;
        // Through an interface or a base class, the member of any class or object that fits it can run.
        const type = checker.getTypeAtLocation(node.expression.expression);
        const receiver = checker.getNonNullableType(checker.getBaseConstraintOfType(type) ?? type);
        for (const member of members.get(calledName(node)) ?? []) {
          if (member.fn === fn || !fitsReceiver(member.owner, receiver, checker)) continue;
          pass(member.fn, node.arguments);
          const targets = implementations.get(node) ?? [];
          targets.push(member.fn);
          implementations.set(node, targets);
        }
      } else if (ts.isIdentifier(node)) {
        // A function that is handed on, as in `list.forEach(run)`, gets arguments that we do not see.
        const ref = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : node;
        const { parent } = ref;
        if (('name' in parent && parent.name === ref) || isAlias(parent) || ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isTypeQueryNode(parent)) return;
        if (ts.isCallExpression(parent) && parent.expression === ref) return;
        for (const fn of namedFunctions(ref, checker)) pass(fn, null);
      }
    });
  }
  // Texts only get added, and `mergeTexts` limits how many, so this ends. A parameter that only passes itself on stays empty.
  const passed = new Map<ts.ParameterDeclaration, Texts>(passedArgs.map(({ param }) => [param, []]));
  for (let changed = true; changed; ) {
    changed = false;
    for (const { param, arg } of passedArgs) {
      const before = passed.get(param)!;
      const after = mergeTexts([...before, ...(arg ? possibleTexts(arg, checker, passed) : [arg])]);
      if (after.length === before.length) continue;
      passed.set(param, after);
      changed = true;
    }
  }
  return { passed, implementations };
}

/** A shared S3 helper can send both reads and writes. Only specialize a literal GET passed straight to fetch. */
function readsObject(call: ts.Node, target: ts.Node, fetch: ts.CallExpression, checker: ts.TypeChecker): boolean {
  if (!ts.isCallExpression(call) || !ts.isFunctionLike(target) || !ts.isPropertyAccessExpression(fetch.expression)) return false;
  const client = checker.getTypeAtLocation(fetch.expression.expression).getSymbol();
  if (client?.name !== 'AwsClient' || !client.valueDeclaration?.getSourceFile().fileName.includes('/node_modules/aws4fetch/')) return false;
  const init = fetch.arguments[1];
  if (!init || !ts.isObjectLiteralExpression(init) || init.properties.some((p) => ts.isSpreadAssignment(p) || ts.isComputedPropertyName(p.name))) return false;
  const methods = init.properties.filter((p) => p.name?.getText().replace(/^['"]|['"]$/g, '') === 'method');
  if (methods.length !== 1 || !ts.isShorthandPropertyAssignment(methods[0])) return false;
  const param = declarationOf(methods[0].name, checker);
  if (!param || !ts.isParameter(param) || param.dotDotDotToken || param.parent !== target || reassignedValues(param, checker).length) return false;
  const index = target.parameters.filter((p) => p.name.getText() !== 'this').indexOf(param);
  const arg = call.arguments[index];
  return !!arg && ts.isStringLiteral(arg) && arg.text === 'GET' && !call.arguments.slice(0, index).some(ts.isSpreadElement);
}

export function analyzeDurableWrites(root: string, extraFiles: Record<string, string> = {}): AnalysisResult {
  const program = loadProgram(root, extraFiles);
  const checker = program.getTypeChecker();

  const allWrites: WriteSite[] = [];
  type CallSite = { target: ts.Node; callNode: ts.Node; awaited: boolean; returnsPromise: boolean; asCallback: boolean; region: ts.CallExpression | null; transactions: Array<string | null> };
  const fnMap = new Map<
    string,
    {
      node: ts.Node;
      file: string;
      line: number;
      symbol: string;
      isAsync: boolean;
      writes: Array<{ site: WriteSite; callNode: ts.CallExpression; region: ts.CallExpression | null }>;
      recursiveCalls: ts.Node[];
      callSites: CallSite[];
      hasBannedPostCommitRelease: boolean;
    }
  >();

  const bodies = new Map<ts.Node, string>();
  const invokedOutsideTx = new Set<string>();
  const invokedInsideTx = new Set<string>();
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
        recursiveCalls: [],
        callSites: [],
        hasBannedPostCommitRelease: false,
      };
      fnMap.set(id, entry);
    }
    entry.isAsync ||= isAsync;
    return entry;
  };

  const targetFiles = program.getSourceFiles().filter((sf) => isTargetFile(relPosix(root, sf.fileName)));
  const uses = collectUses(targetFiles, checker);
  const { passed, implementations } = collectCalls(targetFiles, checker, uses);
  const uploads = collectUploads(targetFiles, uses, checker);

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

    const addCallSite = (entry: ReturnType<typeof ensureFn>, decl: ts.SignatureDeclaration, node: ts.Node, owner: WriteOwner, asCallback = false) => {
      const targetFile = relPosix(root, decl.getSourceFile().fileName);
      if (!isTargetFile(targetFile)) return;
      const targetOwner = enclosingNamedFunction(decl) ?? moduleLevelOwner(decl);
      const ownerId = `${targetFile}#${targetOwner.symbol}`;
      if (ownerId === `${rel}#${owner.symbol}`) {
        if (decl === owner.node || (ts.isPropertyDeclaration(owner.node) && memberFunctions(owner.node, checker).includes(decl))) {
          entry.recursiveCalls.push(node);
        }
        return;
      }
      bodies.set(decl, ownerId);
      const region = enclosingAtomicRegion(node, owner.node, checker);
      (region ? invokedInsideTx : invokedOutsideTx).add(ownerId);
      entry.callSites.push({
        target: decl,
        callNode: node,
        awaited: isAwaited(node, owner.node) || isPromiseChained(node, owner.node),
        returnsPromise: returnsPromise(node, decl, checker),
        asCallback,
        region,
        transactions: ts.isCallExpression(node) ? node.arguments.map((arg) => transactionObjectRegion(arg, checker)) : [],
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

        const classified = classifyWriteCall(node, checker, rel, owner.node, passed, uploads);
        // `const save = f ? one : two; save()` can run both. TypeScript names only one.
        const called = namedFunctions(node.expression, checker);
        const targets = new Set(called.length > 0 ? called : [calledFunction(node, checker)]);
        // A classified store call (such as a mailbox RPC) already counts at this site.
        if (!classified) for (const fn of implementations.get(node) ?? []) targets.add(fn);
        for (const fn of targets) if (fn && ts.isFunctionLike(fn)) addCallSite(entry, fn, node, owner);
        // `storage.transaction(save)` and `ids.map(save)` run `save`, like an inline callback.
        for (const arg of node.arguments) {
          if (!isInlineCallback(node, arg)) continue;
          for (const callback of namedFunctions(arg, checker)) addCallSite(entry, callback, arg, owner, true);
        }

        if (classified) {
          const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          const region = enclosingAtomicRegion(node, owner.node, checker);
          const atomicRegion = atomicRegionFor(regionKey(region) ?? transactionObjectRegion(ts.isPropertyAccessExpression(node.expression) ? node.expression.expression : undefined, checker), [classified.store]);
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

  // Two object literals can share an inventory name. Only follow the body that fits this receiver.
  const targets = new Map<ts.Node, ReturnType<typeof ensureFn>>();
  for (const [node, id] of bodies) {
    const owner = fnMap.get(id);
    if (!owner) continue;
    const callSites = owner.callSites.filter((cs) => contains(node, cs.callNode));
    const writes = owner.writes.filter((w) => contains(node, w.callNode));
    targets.set(node, { ...owner, node, callSites, writes });
  }

  const transitiveStores = new Map<ts.Node, Set<StoreKind>>();
  const getStores = (node: ts.Node, stack = new Set<ts.Node>(), call?: ts.Node): Set<StoreKind> => {
    const entry = targets.get(node);
    const reads = call && entry?.writes.filter((w) => w.site.operation === 's3.fetch' && readsObject(call, node, w.callNode, checker));
    const cached = !reads?.length && transitiveStores.get(node);
    if (cached) return cached;
    if (stack.has(node)) return new Set();
    stack.add(node);
    const stores = new Set<StoreKind>();
    if (entry) {
      for (const w of entry.writes) if (!reads?.includes(w)) stores.add(w.site.store);
      for (const cs of entry.callSites) {
        for (const store of getStores(cs.target, stack, cs.callNode)) stores.add(store);
      }
    }
    stack.delete(node);
    if (!reads?.length) transitiveStores.set(node, stores);
    return stores;
  };

  const storesAt = (cs: CallSite) => getStores(cs.target, new Set(), cs.callNode);

  /** False for a helper that only prepares D1 statements for its caller to run. */
  const executesWrite = (id: ts.Node, stack = new Set<ts.Node>()): boolean => {
    const entry = targets.get(id);
    if (!entry || stack.has(id)) return false;
    stack.add(id);
    return entry.writes.some((w) => !w.site.operation.startsWith('d1.prepare(')) || entry.callSites.some((cs) => executesWrite(cs.target, stack));
  };

  /** The helper only makes synchronous writes and never pauses, so they are done when the call returns. */
  const writesAtOnce = (id: ts.Node, stack = new Set<ts.Node>()): boolean => {
    const entry = targets.get(id);
    if (!entry || stack.has(id)) return true;
    stack.add(id);
    return (
      [...getStores(id)].every((s) => !ASYNC_STORES.has(s)) &&
      pausesIn(entry.node).length === 0 &&
      !entry.writes.some((w) => isPromiseChained(w.callNode, entry.node)) &&
      entry.callSites.every((cs) => storesAt(cs).size === 0 || (!isPromiseChained(cs.callNode, entry.node) && writesAtOnce(cs.target, stack)))
    );
  };

  /** The transaction of the caller that all writes of a helper go through. `null` if one of them can use another store or transaction. */
  const transactionOf = (cs: CallSite, stack = new Set<ts.Node>()): string | null => {
    if (!cs.transactions.some(Boolean) || stack.has(cs.target)) return null;
    const entry = targets.get(cs.target);
    if (!entry) return null;
    const next = new Set(stack).add(cs.target);
    const used = [
      ...entry.writes.map((w) => w.site.atomicRegion),
      ...entry.callSites.filter((inner) => storesAt(inner).size > 0).map((inner) => transactionOf(inner, next)),
    ];
    const fn = ts.isFunctionLike(entry.node) ? entry.node : null;
    const received = used.map((region) => cs.transactions[fn?.parameters.findIndex((p) => region === `transaction:@${p.getStart()}`) ?? -1] ?? null);
    return received.length > 0 && received.every((region) => region === received[0]) ? received[0] : null;
  };

  const functions: FunctionWriteSummary[] = [];
  for (const [id, entry] of fnMap) {
    const writingCallSites = entry.callSites.filter((cs) => storesAt(cs).size > 0);
    const hasAwaitedWritingCall = writingCallSites.some((cs) => cs.awaited);
    const hasPromiseChain =
      entry.writes.some((w) => isPromiseChained(w.callNode, entry.node)) ||
      writingCallSites.some((cs) => isPromiseChained(cs.callNode, entry.node));
    // A helper call that returns a promise, or that starts an R2, D1, S3, queue or RPC write, is a step even when it is
    // returned, kept in a variable or dropped, and not awaited where it is called.
    const startsWork = writingCallSites.some(
      (cs) =>
        executesWrite(cs.target) &&
        (cs.returnsPromise || [...storesAt(cs)].some((s) => ASYNC_STORES.has(s) && !TRANSACTION_STORES.has(s))),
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
    // The statement of a helper that only prepares it runs in a `batch` or `run` that counts itself, or in code that we do not see.
    const isHandedToUnseenCode = (node: ts.Node): boolean =>
      !entry.writes.some((w) => !w.site.operation.startsWith('d1.prepare(') && contains(w.callNode, node)) &&
      !writingCallSites.some((cs) => executesWrite(cs.target) && contains(cs.callNode, node)) &&
      !!ts.findAncestor(node, (n) => (n === entry.node || ts.isStatement(n) ? 'quit' : ts.isCallExpression(n.parent) && n.parent.expression !== n));
    // `p.then(onOk, onError)` runs only one of the two.
    const areThenBranches = (a: Step, b: Step): boolean =>
      a.asCallback && b.asCallback && a.node !== b.node && a.node.parent === b.node.parent && ts.isCallExpression(a.node.parent) && calledName(a.node.parent) === 'then';
    // `save()` or `then(save)`, where `save` is one of two functions. A `+=` runs both the getter and the setter.
    const areChoices = (a: Step, b: Step): boolean => a.node === b.node && !a.direct && !b.direct && (a.asCallback || ts.isCallExpression(a.node));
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
      alarmStorage?: string;
      kvStorage?: string;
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
      const receiver = !site.atomicRegion && ts.isPropertyAccessExpression(callNode.expression) ? callNode.expression.expression : undefined;
      const alarmReceiver = site.store === 'do_alarm' ? receiver : undefined;
      const kvReceiver = site.store === 'do_sync_kv' && receiver && ts.isPropertyAccessExpression(receiver) && receiver.name.text === 'kv'
        ? receiver.expression : undefined;
      const object = alarmReceiver ?? kvReceiver;
      const identity = object && receiverIdentity(object, checker);
      // Keep every detected write in the inventory. Only reachable writes can add a commit step.
      if (object && identity === undefined) continue;
      addStep(
        {
          node: callNode,
          awaited: site.awaited && ASYNC_STORES.has(site.store),
          promiseChained: isPromiseChained(callNode, entry.node),
          asyncStore: ASYNC_STORES.has(site.store),
          inLoop: isInsideLoop(callNode, entry.node),
          onlyPrepares: site.operation.startsWith('d1.prepare('),
          direct: true,
          alarmStorage: alarmReceiver ? identity : undefined,
          kvStorage: kvReceiver ? identity : undefined,
          asCallback: false,
        },
        site.atomicRegion,
        region,
      );
    }
    for (const cs of asyncControlFlow ? writingCallSites : []) {
      const targetStores = [...storesAt(cs)];
      addStep(
        {
          node: cs.callNode,
          awaited: (cs.awaited || cs.returnsPromise) && !writesAtOnce(cs.target),
          promiseChained: isPromiseChained(cs.callNode, entry.node),
          asyncStore: targetStores.some((s) => ASYNC_STORES.has(s)),
          inLoop: isInsideLoop(cs.callNode, entry.node),
          onlyPrepares: !executesWrite(cs.target) && !(directFlow && cs.awaited && isHandedToUnseenCode(cs.callNode)),
          direct: false,
          asCallback: cs.asCallback,
        },
        atomicRegionFor(regionKey(cs.region) ?? transactionOf(cs), targetStores),
        cs.region,
      );
    }

    const effectiveSteps = steps.filter((s) => !s.onlyPrepares);
    const pauses = pausesIn(entry.node);
    const isStatementBuilderOnly =
      entry.writes.length > 0 &&
      entry.writes.every((w) => w.site.operation.startsWith('d1.prepare(')) &&
      writingCallSites.length === 0;

    const recursiveWrite = entry.recursiveCalls.some((call) => effectiveSteps.some((step) => {
      if (step.inOneTransaction || areMutuallyExclusive(call, step.node, entry.node)) return false;
      if (step.asyncStore || step.promiseChained || isPromiseChained(call, entry.node)) return true;
      const reachable = pauses.filter(({ node }) =>
        !areMutuallyExclusive(node, call, entry.node) && !areMutuallyExclusive(node, step.node, entry.node));
      return pauseBetween(call, step.node, reachable, uses, checker) ||
        reachable.some((pause) => pause.fn === entry.node && pause.at < call.end);
    }));
    const hasAwaitedLoopWrite = effectiveSteps.some(
      (s) =>
        !s.inOneTransaction &&
        (((s.awaited || s.promiseChained || s.asyncStore) && (directFlow || s.direct ? s.inLoop : isInsideLoop(s.node, runningFunction(s.node, entry.node)))) ||
          isInLoopWithAwait(s.node, s.direct ? entry.node : runningFunction(s.node, entry.node)) ||
          (s.direct && runsIn(s.node, entry.node, uses, checker).some((run) => isInLoopWithAwait(run.at, entry.node)))),
    );

    if (
      entry.writes.length === 0 &&
      !(asyncControlFlow && (hasAwaitedWritingCall || startsWork) && (effectiveSteps.length >= 2 || hasAwaitedLoopWrite || recursiveWrite))
    ) {
      continue;
    }

    const independent = (a: Step, b: Step): boolean => {
      if (a.promiseChained || b.promiseChained) return true;
      if ((a.alarmStorage && a.alarmStorage === b.kvStorage) || (b.alarmStorage && b.alarmStorage === a.kvStorage)) {
        return runningFunction(a.node, entry.node) !== runningFunction(b.node, entry.node);
      }
      return a.awaited || b.awaited || a.asyncStore || b.asyncStore;
    };
    let hasSequentialPair = false;
    for (let i = 0; i < effectiveSteps.length && !hasSequentialPair; i++) {
      if (effectiveSteps[i].direct && !effectiveSteps[i].inOneTransaction && pauseBetween(effectiveSteps[i].node, effectiveSteps[i].node, pauses, uses, checker)) hasSequentialPair = true;
      for (let j = i + 1; j < effectiveSteps.length; j++) {
        if (
          !areMutuallyExclusive(effectiveSteps[i].node, effectiveSteps[j].node, entry.node) &&
          !areThenBranches(effectiveSteps[i], effectiveSteps[j]) &&
          !areChoices(effectiveSteps[i], effectiveSteps[j]) &&
          areSeparate(effectiveSteps[i], effectiveSteps[j]) &&
          (independent(effectiveSteps[i], effectiveSteps[j]) ||
            pauseBetween(effectiveSteps[i].node, effectiveSteps[j].node, pauses, uses, checker))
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

    if (recursiveWrite) reasons.push('recursive durable write across a pause');

    const multiStep =
      (hasSequentialPair || hasAwaitedLoopWrite || recursiveWrite) &&
      !isPureTxSubHelper &&
      !isStatementBuilderOnly;

    if (entry.writes.length === 0 && !hasAwaitedWritingCall && !multiStep) continue;

    const stores = new Set<StoreKind>(entry.writes.map((w) => w.site.store));
    if (asyncBody || multiStep) {
      for (const cs of writingCallSites) {
        for (const s of storesAt(cs)) stores.add(s);
      }
    }

    functions.push({
      id,
      file: entry.file,
      line: entry.symbol === '<module>' && entry.writes.length > 0 ? entry.writes[0].site.line : entry.line,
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
