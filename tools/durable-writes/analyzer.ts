import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

export type Subsystem = 'mailbox' | 'sweeper' | 'outbox' | 'link-storage';
export type StoreKind =
  | 'do_sql'
  | 'do_kv'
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
const DO_KV_METHODS = new Set(['put', 'delete', 'deleteAll']);
const DO_ALARM_METHODS = new Set(['setAlarm', 'deleteAlarm']);
const R2_WRITE_METHODS = new Set(['put', 'delete', 'createMultipartUpload', 'resumeMultipartUpload']);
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

function collectFileConsts(sf: ts.SourceFile): Map<string, ts.Expression> {
  const map = new Map<string, ts.Expression>();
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
  visit(sf);
  return map;
}

function resolveStaticString(
  expr: ts.Expression,
  consts: Map<string, ts.Expression>,
  seen = new Set<string>(),
): string | null {
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
  if (ts.isTemplateExpression(expr)) {
    let out = expr.head.text;
    for (const span of expr.templateSpans) {
      const resolved = resolveStaticString(span.expression, consts, seen);
      out += resolved ?? ' ? ';
      out += span.literal.text;
    }
    return out;
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = resolveStaticString(expr.left, consts, seen);
    const right = resolveStaticString(expr.right, consts, seen);
    if (left !== null || right !== null) return `${left ?? ' ? '}${right ?? ' ? '}`;
    return null;
  }
  if (ts.isIdentifier(expr)) {
    if (seen.has(expr.text)) return null;
    const init = consts.get(expr.text);
    if (!init) return null;
    const next = new Set(seen);
    next.add(expr.text);
    return resolveStaticString(init, consts, next);
  }
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) {
    return resolveStaticString(expr.expression, consts, seen);
  }
  return null;
}

function isMutatingSqlText(sql: string | null): boolean {
  if (sql === null) return false;
  const stripped = sql.replace(/--[^\n]*/g, ' ').trim();
  if (/^(SELECT|EXPLAIN|PRAGMA)\b/i.test(stripped)) return false;
  return MUTATING_SQL.test(stripped);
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

function findPrepareSqlArg(expr: ts.Expression): ts.Expression | null {
  if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression)) {
    if (expr.expression.name.text === 'prepare' && expr.arguments.length >= 1) {
      return expr.arguments[0];
    }
    return findPrepareSqlArg(expr.expression.expression);
  }
  return null;
}

function enclosingNamedFunction(node: ts.Node): {
  node: ts.FunctionLikeDeclaration;
  symbol: string;
  isAsync: boolean;
} | null {
  let cur: ts.Node | undefined = node;
  while (cur) {
    if (ts.isMethodDeclaration(cur) || ts.isConstructorDeclaration(cur)) {
      const parent = cur.parent;
      const cls = ts.isClassLike(parent) && parent.name ? parent.name.text : 'AnonymousClass';
      const name = ts.isConstructorDeclaration(cur) ? 'constructor' : cur.name.getText();
      const isAsync = !!cur.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword);
      return { node: cur, symbol: `${cls}.${name}`, isAsync };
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
): { store: StoreKind; operation: string } | null {
  const expr = call.expression;

  if (ts.isIdentifier(expr)) {
    const name = expr.text;
    if (name === 'deleteS3Object') return { store: 's3', operation: 'deleteS3Object' };
    if (name === 's3Request' && call.arguments.length >= 2) {
      const method = resolveStaticString(call.arguments[1], consts);
      if (method && ['PUT', 'POST', 'DELETE'].includes(method.toUpperCase())) {
        return { store: 's3', operation: `s3Request(${method.toUpperCase()})` };
      }
      if (method === null) return { store: 's3', operation: 's3Request(dynamic)' };
    }
    if (relFile === 'packages/link-storage/src/s3.ts') {
      if (name === 'fetcher') return { store: 's3', operation: 's3Request.fetcher' };
      if (name === 'send' && call.arguments.length >= 1) {
        const method = resolveStaticString(call.arguments[0], consts);
        if (method === 'DELETE') return { store: 's3', operation: 'deleteS3Object(DELETE)' };
      }
    }
    if (relFile === 'packages/link-storage/src/check.ts') {
      if (name === 'call' && call.arguments.length >= 2) {
        const method = resolveStaticString(call.arguments[1], consts);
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
    const sqlText = call.arguments.length > 0 ? resolveStaticString(call.arguments[0], consts) : null;
    if (sqlText === null && call.arguments.length > 0) {
      const raw = call.arguments[0].getText();
      if (/SCHEMA|LEDGER|INDEX/i.test(raw)) return { store: 'do_sql', operation: `sql.exec(${raw})` };
      return null;
    }
    if (isMutatingSqlText(sqlText)) {
      const verb = sqlText!.trim().split(/\s+/, 2).join(' ').slice(0, 48);
      return { store: 'do_sql', operation: `sql.exec(${verb})` };
    }
    return null;
  }

  // 2. DO KV & Alarms: DurableObjectStorage
  if (typeNameIncludes(checker, recvType, ['DurableObjectStorage'])) {
    if (DO_KV_METHODS.has(method)) return { store: 'do_kv', operation: `storage.${method}` };
    if (DO_ALARM_METHODS.has(method)) return { store: 'do_alarm', operation: `storage.${method}` };
  }

  // 3. R2: R2Bucket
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

  // 4. D1 & LinkDatabase: batch & mutating prepare(...).run/all/first & mutating prepare(...) builders
  if (method === 'batch' && (typeNameIncludes(checker, recvType, ['D1Database', 'LinkDatabase']) || hasPropertyNames(recvType, ['prepare', 'batch']))) {
    return { store: 'd1', operation: 'd1.batch' };
  }
  if ((method === 'run' || method === 'all' || method === 'first') && typeNameIncludes(checker, recvType, ['D1PreparedStatement', 'LinkStatement'])) {
    const sqlArg = findPrepareSqlArg(receiver);
    const sqlText = sqlArg ? resolveStaticString(sqlArg, consts) : null;
    if (isMutatingSqlText(sqlText)) {
      const verb = sqlText!.trim().split(/\s+/, 2).join(' ').slice(0, 48);
      return { store: 'd1', operation: `d1.${method}(${verb})` };
    }
    return null;
  }
  if (method === 'prepare' && (typeNameIncludes(checker, recvType, ['D1Database', 'LinkDatabase', 'D1DatabaseSession']) || hasPropertyNames(recvType, ['prepare']))) {
    let cur: ts.Node = call.parent;
    while (ts.isPropertyAccessExpression(cur) || ts.isCallExpression(cur)) {
      if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
        const m = cur.expression.name.text;
        if (m === 'run' || m === 'all' || m === 'first') return null;
      }
      cur = cur.parent;
    }
    if (isInsideBatchCall(call, boundary)) return null;
    const sqlText = call.arguments.length > 0 ? resolveStaticString(call.arguments[0], consts) : null;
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
    typeNameIncludes(checker, recvType, ['Mailbox', 'ConsumerMailbox', 'SendMailbox', 'DurableObjectStub'])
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
      node: ts.FunctionLikeDeclaration;
      file: string;
      line: number;
      symbol: string;
      isAsync: boolean;
      writes: Array<{ site: WriteSite; callNode: ts.CallExpression }>;
      callees: Set<string>;
      callSites: Array<{ targetId: string; callNode: ts.CallExpression; awaited: boolean; atomicRegion: string | null }>;
      hasBannedPostCommitRelease: boolean;
    }
  >();

  let restorePortsHasRelease = false;

  const ensureFn = (
    fnNode: ts.FunctionLikeDeclaration,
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

  for (const sf of program.getSourceFiles()) {
    const rel = relPosix(root, sf.fileName);
    if (!isTargetFile(rel)) continue;
    const consts = collectFileConsts(sf);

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

    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const owner = enclosingNamedFunction(node);
        if (owner) {
          const entry = ensureFn(owner.node, rel, owner.symbol, owner.isAsync);

          const sig = checker.getResolvedSignature(node);
          const decl = sig?.declaration;
          if (decl && ts.isFunctionLike(decl)) {
            const targetFile = relPosix(root, decl.getSourceFile().fileName);
            if (isTargetFile(targetFile)) {
              const targetOwner = enclosingNamedFunction(decl);
              if (targetOwner) {
                const targetId = `${targetFile}#${targetOwner.symbol}`;
                if (targetId !== `${rel}#${owner.symbol}`) {
                  entry.callees.add(targetId);
                  entry.callSites.push({
                    targetId,
                    callNode: node,
                    awaited: isAwaited(node, owner.node),
                    atomicRegion: enclosingAtomicRegion(node, owner.node),
                  });
                }
              }
            }
          }

          const classified = classifyWriteCall(node, checker, consts, rel, owner.node);
          if (classified) {
            const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
            const atomicRegion = enclosingAtomicRegion(node, owner.node);
            const awaited = isAwaited(node, owner.node) || isInsideLoop(node, owner.node);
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
    // Include functions with direct durable writes, OR async functions combining >= 2 writing steps (including awaited + sync tx!)
    type Step = { key: string; node: ts.Node; awaited: boolean; inLoop: boolean; storeOnlyPrepare: boolean };
    const steps: Step[] = [];
    const seenRegions = new Set<string>();
    for (const w of entry.writes) {
      if (w.site.atomicRegion) {
        if (seenRegions.has(w.site.atomicRegion)) continue;
        seenRegions.add(w.site.atomicRegion);
        steps.push({
          key: w.site.atomicRegion,
          node: w.callNode,
          awaited: w.site.awaited,
          inLoop: isInsideLoop(w.callNode, entry.node),
          storeOnlyPrepare: false,
        });
      } else {
        steps.push({
          key: `direct@${w.site.line}:${w.site.operation}`,
          node: w.callNode,
          awaited: w.site.awaited,
          inLoop: isInsideLoop(w.callNode, entry.node),
          storeOnlyPrepare: w.site.operation.startsWith('d1.prepare('),
        });
      }
    }
    if (entry.isAsync) {
      for (const cs of writingCallSites) {
        if (cs.atomicRegion) {
          if (seenRegions.has(cs.atomicRegion)) continue;
          seenRegions.add(cs.atomicRegion);
          steps.push({
            key: cs.atomicRegion,
            node: cs.callNode,
            awaited: cs.awaited,
            inLoop: isInsideLoop(cs.callNode, entry.node),
            storeOnlyPrepare: false,
          });
        } else {
          steps.push({
            key: `call@${cs.callNode.getStart()}:${cs.targetId}`,
            node: cs.callNode,
            awaited: cs.awaited,
            inLoop: isInsideLoop(cs.callNode, entry.node),
            storeOnlyPrepare: false,
          });
        }
      }
    }

    const effectiveSteps = steps.filter((s) => !s.storeOnlyPrepare);
    const isStatementBuilderOnly =
      entry.writes.length > 0 &&
      entry.writes.every((w) => w.site.operation.startsWith('d1.prepare(')) &&
      writingCallSites.length === 0;

    if (entry.writes.length === 0 && !(entry.isAsync && hasAwaitedWritingCall && effectiveSteps.length >= 2)) {
      continue;
    }

    let hasSequentialPair = false;
    for (let i = 0; i < effectiveSteps.length && !hasSequentialPair; i++) {
      for (let j = i + 1; j < effectiveSteps.length; j++) {
        if (
          !areMutuallyExclusive(effectiveSteps[i].node, effectiveSteps[j].node, entry.node) &&
          (effectiveSteps[i].awaited || effectiveSteps[j].awaited)
        ) {
          hasSequentialPair = true;
          break;
        }
      }
    }
    const hasAwaitedLoopWrite = entry.isAsync && effectiveSteps.some((s) => s.awaited && s.inLoop);

    const isPureTxSubHelper =
      !entry.isAsync &&
      entry.writes.every((w) => w.site.store === 'do_sql') &&
      invokedInsideTx.has(id) &&
      !invokedOutsideTx.has(id);

    const reasons: string[] = [];
    if (entry.isAsync && hasSequentialPair) {
      reasons.push(`${effectiveSteps.length} sequential durable write steps across await`);
    }
    if (hasAwaitedLoopWrite) {
      reasons.push('awaited durable write inside loop');
    }

    const multiStep = entry.isAsync && (hasSequentialPair || hasAwaitedLoopWrite) && !isPureTxSubHelper && !isStatementBuilderOnly;

    const stores = new Set<StoreKind>(entry.writes.map((w) => w.site.store));
    if (entry.isAsync) {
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
