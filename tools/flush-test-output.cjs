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
  const toExitCode = (value) => (value == null ? 0 : Number(value) || 0);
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

  process.exit = function flushBeforeExit(...args) {
    const requested = toExitCode(args.length === 0 ? process.exitCode : args[0]);
    if (args.length > 0 && !drainingExit) {
      process.exitCode = requested;
    }
    if (stdout.destroyed || Boolean(stdout.errored)) {
      return rawExit(requested || 1);
    }
    while (stdout.writableCorked > 0) {
      stdout.uncork();
    }
    if (!hasPendingOutput()) {
      return rawExit(requested);
    }
    if (drainingExit) {
      drainingExit.code = drainingExit.code || requested;
      return;
    }
    const origWrite = stdout.write;
    drainingExit = { code: requested };
    stdout.write = () => false;
    if (stdout._writableState) {
      stdout._writableState.needDrain = true;
    }
    startStallMonitor(false);
    const finish = (failed) => {
      stdout.off('drain', onDrain);
      stdout.off('error', onBroken);
      stdout.off('close', onBroken);
      stdout.write = origWrite;
      const code = drainingExit.code || toExitCode(process.exitCode);
      rawExit(failed ? code || 1 : code);
    };
    const onDrain = () => finish(false);
    const onBroken = () => finish(true);
    stdout.once('drain', onDrain);
    stdout.once('error', onBroken);
    stdout.once('close', onBroken);
  };
}
