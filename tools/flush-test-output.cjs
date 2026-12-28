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
  const queuedBytes = () => stdout._handle?.writeQueueSize ?? 0;
  let lastSent;
  let stalledSince;

  // Carry the same deadline into exit if the reader has already stalled.
  function checkStall() {
    const sent = (stdout._bytesDispatched ?? stdout.bytesWritten ?? 0) - queuedBytes();
    const now = performance.now();
    if (stalledSince === undefined || sent !== lastSent) {
      stalledSince = now;
      lastSent = sent;
    }
    if (now - stalledSince < STALL_SECONDS * 1000) return;
    try {
      console.error(`The test report is incomplete: nothing read stdout for ${STALL_SECONDS} seconds.`);
    } finally {
      rawExit(1);
    }
  }

  if (!process.env.NODE_TEST_CONTEXT) {
    setInterval(() => {
      if (!stdout.writableLength || process.getActiveResourcesInfo().includes('ProcessWrap')) {
        stalledSince = undefined;
      } else {
        checkStall();
      }
    }, 1000).unref();
  }

  // A socket has one write in libuv. Later writes are still in writableBuffer.
  // Keep the original chunks because Node mutates the vector during dispatch.
  let inFlight;
  if (stdout._writeGeneric && !stdout.isTTY && stdout._handle?.writeQueueSize != null) {
    const write = stdout._writeGeneric;
    stdout._writeGeneric = function (vector, data, encoding, done) {
      inFlight = { chunks: vector ? data.slice() : [{ chunk: data, encoding }] };
      write.call(this, vector, data, encoding, (err) => {
        inFlight = undefined;
        done(err);
      });
    };

    // Node resets stdout.destroyed before destroy() returns and defers 'close'.
    const destroy = stdout._destroy;
    stdout._destroy = function (err, done) {
      if (inFlight) inFlight.aborted = true;
      destroy.call(this, err, done);
    };
  }

  const bytes = ({ chunk, encoding }) => Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);

  // Returning from process.exit would run the caller and timers. With the event
  // loop stopped, only we can advance the pipe. Write just the unsent suffix.
  function flush(failure) {
    const { writeSync } = require('node:fs');
    const wait = new Int32Array(new SharedArrayBuffer(4));
    function send(buffer) {
      let offset = 0;
      while (offset < buffer.length) {
        try {
          offset += writeSync(stdout.fd, buffer, offset, buffer.length - offset);
          stalledSince = undefined;
        } catch (error) {
          if (error.code !== 'EAGAIN') return rawExit(failure);
          checkStall();
          Atomics.wait(wait, 0, 0, 2);
        }
      }
    }
    const queued = queuedBytes();
    if (queued) {
      const buffers = inFlight.chunks.map(bytes);
      const current = buffers.length === 1 ? buffers[0] : Buffer.concat(buffers);
      send(current.subarray(-queued));
    }
    for (const entry of stdout.writableBuffer) send(bytes(entry));
  }

  let drainingCode;
  process.exit = function flushBeforeExit(...args) {
    if (process._exiting) return rawExit(...args);
    if (args.length) process.exitCode = args[0];
    const code = drainingCode || process.exitCode || 0;
    const failure = (code & 0xff) === 0 ? 1 : code;
    if (stdout.destroyed || stdout.errored || inFlight?.aborted) return rawExit(failure);
    if (drainingCode !== undefined) return rawExit(code);
    while (stdout.writableCorked > 0) stdout.uncork();
    if (inFlight) {
      drainingCode = code;
      flush(failure);
      if (stdout.writableNeedDrain && !stdout.writableEnded) stdout.emit('drain');
    }
    rawExit(code);
  };
}
