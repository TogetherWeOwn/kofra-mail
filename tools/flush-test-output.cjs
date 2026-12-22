// Node's --test-force-exit drops output still queued for a piped stdout (nodejs/node#64833).
// Without a write buffer the reporter waits for each write, so the exit comes after the last one.
const { stdout } = process;
stdout._writableState.highWaterMark = 0;

// A reader can stop for good. After the last test process ends, 30 s without progress fails the run.
const STALL_SECONDS = 30;
if (!process.env.NODE_TEST_CONTEXT) {
  let sent = 0;
  let stalled = 0;
  setInterval(() => {
    const now = stdout.bytesWritten - stdout._handle?.writeQueueSize;
    const testing = process.getActiveResourcesInfo().includes('ProcessWrap');
    stalled = testing || !stdout.writableLength || now !== sent ? 0 : stalled + 1;
    sent = now;
    if (stalled < STALL_SECONDS) return;
    console.error(`The test report is incomplete: nothing read stdout for ${STALL_SECONDS} seconds.`);
    process.exit(1);
  }, 1000).unref();
}
