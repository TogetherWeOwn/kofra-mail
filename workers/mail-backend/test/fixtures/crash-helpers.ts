import type { CrashSweepReport } from './crash-lab.ts';

export const CRASH_TEST_IDS = [
  'crash-delivery-inbound',
  'crash-delivery-98-abandoned-resend',
  'crash-delivery-98-late-duplicate-restore',
  'crash-delivery-inbound-no-msgid',
  'crash-delivery-internal-handoff',
  'crash-send-external',
  'crash-send-results-recovery',
  'crash-send-with-file-link',
  'crash-undo',
  'crash-draft',
  'crash-star',
  'crash-move',
  'crash-delete-112-purge',
  'crash-delete-112-post-restore',
  'crash-delete-case-retention',
  'crash-restore',
  'crash-snapshot',
  'crash-sweeper-outbox',
  'crash-link-storage-locations',
  'crash-link-storage-uploads-sweep',
  'crash-link-storage-check',
  'crash-link-sweep-starvation',
] as const;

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

export function printReport(reports: CrashSweepReport[], report: CrashSweepReport): void {
  reports.push(report);
  console.log(
    `[crash-lab] ${report.operation}: writes=${report.baselineWrites.length} single=${report.singleCrashPassed}/${report.singleCrashPoints} double=${report.doubleCrashPassed}/${report.doubleCrashPoints} counterexamples=${report.counterexamples.length}`,
  );
  for (const ce of report.counterexamples.slice(0, 6)) {
    const w = ce.write ? `${ce.write.store}:${ce.write.op}(${ce.write.detail})` : 'n/a';
    console.log(`  counterexample @ ${ce.point} [${w}]: ${ce.detail.slice(0, 260)}`);
  }
}

export function printTotals(suite: string, reports: CrashSweepReport[]): void {
  const totalWrites = reports.reduce((s, r) => s + r.baselineWrites.length, 0);
  const totalSingle = reports.reduce((s, r) => s + r.singleCrashPoints, 0);
  const totalSinglePass = reports.reduce((s, r) => s + r.singleCrashPassed, 0);
  const totalDouble = reports.reduce((s, r) => s + r.doubleCrashPoints, 0);
  const totalDoublePass = reports.reduce((s, r) => s + r.doubleCrashPassed, 0);
  const totalCe = reports.reduce((s, r) => s + r.counterexamples.length, 0);
  console.log(
    `[crash-lab:${suite}] TOTAL operations=${reports.length} baseline_writes=${totalWrites} single=${totalSinglePass}/${totalSingle} double=${totalDoublePass}/${totalDouble} counterexamples=${totalCe}`,
  );
}
