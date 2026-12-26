// Node's --test-force-exit drops output still queued for a piped stdout (nodejs/node#64833).
const INSTALLED = Symbol.for('riaklo.flushTestOutput');
if (!process[INSTALLED]) {
  process[INSTALLED] = true;

  const { stdout } = process;
  if (stdout._writableState) {
    stdout._writableState.highWaterMark = 0;
  }

  const STALL_SECONDS = 30;
  const rawExit = process.exit.bind(process);
  const nonzero = (code) => ((code & 0xff) === 0 ? 1 : code);
  const hasPendingOutput = () =>
    stdout.writableLength > 0 ||
    (stdout._handle?.writeQueueSize ?? 0) > 0 ||
    Boolean(stdout._writableState?.writing);
  const bytesSentToKernel = () =>
    (stdout._bytesDispatched ?? stdout.bytesWritten ?? 0) - (stdout._handle?.writeQueueSize ?? 0);

  let drainingExit = null;
  let stallTimer = null;

  function startStallMonitor(waitForTestProcesses) {
    if (stallTimer) return;
    let sent = bytesSentToKernel();
    let stalled = 0;
    stallTimer = setInterval(() => {
      const now = bytesSentToKernel();
      const testing =
        waitForTestProcesses && !drainingExit && process.getActiveResourcesInfo().includes('ProcessWrap');
      stalled = testing || !hasPendingOutput() || now !== sent ? 0 : stalled + 1;
      sent = now;
      if (stalled < STALL_SECONDS) return;
      try {
        console.error(`The test report is incomplete: nothing read stdout for ${STALL_SECONDS} seconds.`);
      } finally {
        rawExit(1);
      }
    }, 1000);
    stallTimer.unref();
  }

  if (!process.env.NODE_TEST_CONTEXT) {
    startStallMonitor(true);
  }

  function validateExitCode(args) {
    if (args.length === 0) {
      return process.exitCode ?? 0;
    }
    const previous = process.exitCode;
    process.exitCode = args[0];
    const validated = process.exitCode ?? 0;
    if (drainingExit) {
      process.exitCode = previous;
    }
    return validated;
  }

  process.exit = function flushBeforeExit(...args) {
    if (process._exiting) {
      return rawExit(...args);
    }
    const requested = validateExitCode(args);
    if (drainingExit) {
      drainingExit.code = drainingExit.code || requested;
      const broken = stdout.destroyed || Boolean(stdout.errored);
      if (broken || !hasPendingOutput()) {
        return drainingExit.finish(broken);
      }
      return;
    }
    if (stdout.destroyed || Boolean(stdout.errored)) {
      return rawExit(nonzero(requested));
    }
    while (stdout.writableCorked > 0) {
      stdout.uncork();
    }
    if (!hasPendingOutput()) {
      return rawExit(requested);
    }
    const origWrite = stdout.write;
    const finish = (failed) => {
      if (!drainingExit) return;
      stdout.off('drain', onDrain);
      stdout.off('error', onBroken);
      stdout.off('close', onBroken);
      stdout.write = origWrite;
      const code = drainingExit.code;
      drainingExit = null;
      rawExit(failed ? nonzero(code) : code);
    };
    const onDrain = () => finish(false);
    const onBroken = () => finish(true);
    drainingExit = { code: requested, finish };
    stdout.write = () => false;
    if (stdout._writableState) {
      stdout._writableState.needDrain = true;
    }
    startStallMonitor(false);
    stdout.once('drain', onDrain);
    stdout.once('error', onBroken);
    stdout.once('close', onBroken);
  };
}
