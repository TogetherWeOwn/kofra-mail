import assert from 'node:assert/strict';
import type { CrashSweepReport } from './crash-lab.ts';

export const CRASH_TEST_IDS = [
  'crash-delivery-inbound',
  'crash-delivery-98-abandoned-resend',
  'crash-delivery-98-late-duplicate-restore',
  'crash-delivery-inbound-no-msgid',
  'crash-delivery-97-lost-original',
  'crash-delivery-internal-handoff',
  'crash-send-external',
  'crash-send-quota-alarm',
  'crash-send-results-recovery',
  'crash-send-with-file-link',
  'crash-undo',
  'crash-draft',
  'crash-star',
  'crash-move',
  'crash-delete-112-purge',
  'crash-delete-112-post-restore',
  'crash-delete-case-retention',
  'crash-read-backgrounds',
  'crash-restore',
  'crash-snapshot',
  'crash-backup-cleanup',
  'crash-sweeper-outbox',
  'crash-link-storage-locations',
  'crash-link-storage-uploads-sweep',
  'crash-link-operator-revoke',
  'crash-link-storage-check',
  'crash-link-storage-probes',
  'crash-link-storage-cli-limit',
  'crash-link-sweep-starvation',
] as const;

export const CRASH_CLOCK_START = Date.parse('2028-01-01T12:00:00Z');

export type CrashTestId = (typeof CRASH_TEST_IDS)[number];

let seq = 0;
const CRLF = '\r\n';

export function makeMime(options: {
  messageId?: string | null;
  subject: string;
  body?: string;
  from?: string;
  to?: string;
  trace?: string;
  attachment?: { name: string; content: string };
}): string {
  const headers: string[] = [];
  if (options.trace) headers.push(`Received: from relay.example.test (${options.trace}); Tue, 01 Dec 2026 12:00:00 +0000`);
  if (options.messageId !== null) headers.push(`Message-ID: ${options.messageId ?? `<crash-${++seq}@example.test>`}`);
  headers.push(`From: ${options.from ?? 'sender@example.net'}`);
  headers.push(`To: ${options.to ?? 'alice@example.test'}`);
  headers.push(`Subject: ${options.subject}`);
  headers.push('Date: Tue, 01 Dec 2026 12:00:00 +0000');
  headers.push('MIME-Version: 1.0');
  const text = options.body ?? `Synthetic body for ${options.subject}`;
  if (!options.attachment) {
    headers.push('Content-Type: text/plain; charset=utf-8');
    return `${headers.join(CRLF)}${CRLF}${CRLF}${text}${CRLF}`;
  }
  const b = 'bnd-fixed-01';
  const attB64 = Buffer.from(options.attachment.content, 'utf8').toString('base64');
  return [
    ...headers,
    `Content-Type: multipart/mixed; boundary="${b}"`,
    '',
    `--${b}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    text,
    `--${b}`,
    'Content-Type: application/octet-stream',
    `Content-Disposition: attachment; filename="${options.attachment.name}"`,
    'Content-Transfer-Encoding: base64',
    '',
    attB64,
    `--${b}--`,
    '',
  ].join(CRLF);
}

export function assertStopIntegrity(report: CrashSweepReport): void {
  const stopErrors = report.counterexamples.filter((ce) => ce.kind !== 'state_diff');
  assert.equal(report.missedStops, 0, `${report.operation}: missedStops=${report.missedStops}\n${stopErrors.map((e) => `${e.point}: ${e.detail}`).join('\n')}`);
  assert.equal(report.writesAfterStop, 0, `${report.operation}: writesAfterStop=${report.writesAfterStop}\n${stopErrors.map((e) => `${e.point}: ${e.detail}`).join('\n')}`);
  assert.equal(report.stopMismatches, 0, `${report.operation}: stopMismatches=${report.stopMismatches}\n${stopErrors.map((e) => `${e.point}: ${e.detail}`).join('\n')}`);
  assert.equal(report.unexpectedExceptions, 0, `${report.operation}: unexpectedExceptions=${report.unexpectedExceptions}\n${stopErrors.map((e) => `${e.point}: ${e.detail}`).join('\n')}`);
  assert.equal(report.singleCrashStopped, report.singleCrashAttempted, `${report.operation}: single stops ${report.singleCrashStopped}/${report.singleCrashAttempted}`);
  assert.equal(report.probeStopped, report.probeAttempted, `${report.operation}: probe stops ${report.probeStopped}/${report.probeAttempted}`);
  assert.equal(report.doubleCrashStopped, report.doubleCrashAttempted, `${report.operation}: double stops ${report.doubleCrashStopped}/${report.doubleCrashAttempted}`);
  assert.deepEqual(stopErrors, [], `${report.operation}: unexpected non-state counterexamples`);
}

export function printReport(reports: CrashSweepReport[], report: CrashSweepReport): void {
  reports.push(report);
  console.log(
    `[crash-lab] ${report.operation}: writes=${report.baselineWrites.length} ` +
      `single_stopped=${report.singleCrashStopped}/${report.singleCrashAttempted} single_passed=${report.singleCrashPassed}/${report.singleCrashAttempted} ` +
      `probes_stopped=${report.probeStopped}/${report.probeAttempted} ` +
      `double_stopped=${report.doubleCrashStopped}/${report.doubleCrashAttempted} double_passed=${report.doubleCrashPassed}/${report.doubleCrashAttempted} ` +
      `missed=${report.missedStops} monitored_after_stop=${report.writesAfterStop} startup_after_stop=${report.startupWritesAfterStop} ` +
      `mismatch=${report.stopMismatches} unexp_err=${report.unexpectedExceptions} counterexamples=${report.counterexamples.length}`,
  );
  for (const ce of report.counterexamples.slice(0, 8)) {
    const w = ce.write ? `${ce.write.store}:${ce.write.op}(${ce.write.detail})` : 'n/a';
    console.log(`  counterexample [${ce.kind}] @ ${ce.point} [${w}]: ${ce.detail.slice(0, 260)}`);
  }
}

export function printTotals(suite: string, reports: CrashSweepReport[]): void {
  const totalWrites = reports.reduce((s, r) => s + r.baselineWrites.length, 0);
  const totalSingleAtt = reports.reduce((s, r) => s + r.singleCrashAttempted, 0);
  const totalSingleStop = reports.reduce((s, r) => s + r.singleCrashStopped, 0);
  const totalSinglePass = reports.reduce((s, r) => s + r.singleCrashPassed, 0);
  const totalProbeAtt = reports.reduce((s, r) => s + r.probeAttempted, 0);
  const totalProbeStop = reports.reduce((s, r) => s + r.probeStopped, 0);
  const totalDoubleAtt = reports.reduce((s, r) => s + r.doubleCrashAttempted, 0);
  const totalDoubleStop = reports.reduce((s, r) => s + r.doubleCrashStopped, 0);
  const totalDoublePass = reports.reduce((s, r) => s + r.doubleCrashPassed, 0);
  const totalMissed = reports.reduce((s, r) => s + r.missedStops, 0);
  const totalAfterStop = reports.reduce((s, r) => s + r.writesAfterStop, 0);
  const totalStartupAfterStop = reports.reduce((s, r) => s + r.startupWritesAfterStop, 0);
  const totalMismatch = reports.reduce((s, r) => s + r.stopMismatches, 0);
  const totalUnexp = reports.reduce((s, r) => s + r.unexpectedExceptions, 0);
  const totalCe = reports.reduce((s, r) => s + r.counterexamples.length, 0);
  console.log(
    `[crash-lab:${suite}] TOTAL operations=${reports.length} baseline_writes=${totalWrites} ` +
      `single_stopped=${totalSingleStop}/${totalSingleAtt} single_passed=${totalSinglePass}/${totalSingleAtt} ` +
      `probes_stopped=${totalProbeStop}/${totalProbeAtt} ` +
      `double_stopped=${totalDoubleStop}/${totalDoubleAtt} double_passed=${totalDoublePass}/${totalDoubleAtt} ` +
      `missed=${totalMissed} monitored_after_stop=${totalAfterStop} startup_after_stop=${totalStartupAfterStop} ` +
      `mismatch=${totalMismatch} unexp_err=${totalUnexp} counterexamples=${totalCe}`,
  );
}
