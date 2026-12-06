// CPU per message of outbound MIME, TypeScript against the Rust module (docs/rust-port-plan.md,
// slice 2). Run from the repository root after tools/rust-mime/build-wasm.sh:
//   node tools/rust-mime/bench-send-mime.ts
// Each scenario builds the way the send path does: the size at send, the sent copy at release and
// the structured request for the provider, from the same message. The CPU time is process user plus
// system time over many iterations on this machine (not a Workers measurement); the median of
// seven alternating rounds is printed so a noisy round does not decide.
import { readFile } from 'node:fs/promises';
import { defaultMimeBuilders, type SendMimeMessage } from '../../workers/mail-backend/src/mailbox-send-mime.ts';
import { enableRustSendMime, installRustMime, rustStats } from '../../workers/mail-backend/src/rust-mime.ts';

const wasm = new URL('../../workers/mail-backend/src/rust/riaklo_mail_parse.wasm', import.meta.url);
const Module = WebAssembly.Module as unknown as new (bytes: Uint8Array) => WebAssembly.Module;
installRustMime(new Module(await readFile(wasm)));

const bytes = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + 7) & 255) as Uint8Array<ArrayBuffer>;
const base: SendMimeMessage = {
  messageId: '<send_001@example.test>', boundary: '=_km_send_001', date: Date.UTC(2026, 0, 2, 3, 4, 5),
  from: { email: 'sender@example.test', name: 'Sender' }, replyTo: [], to: [{ email: 'reader@example.test', name: 'Reader' }], cc: [], bcc: [],
  subject: 'Quarterly notes', text: 'Hello,\nHere are the notes.\n', attachments: [],
};
const paragraph = 'The quick brown fox jumps over the lazy dog. Café, naïve, 界🌍.\n';
type Scenario = { name: string; message: SendMimeMessage; parts: Uint8Array<ArrayBuffer>[]; version: number; iterations: number };
const scenario = (name: string, message: Partial<SendMimeMessage>, sizes: number[], version: number, iterations: number): Scenario => {
  const parts = sizes.map(bytes);
  return { name, version, iterations, parts, message: { ...base, ...message, attachments: sizes.map((size, i) => ({ name: `file-${i}.bin`, type: 'application/octet-stream', size })) } };
};
const scenarios: Scenario[] = [
  scenario('short text message', {}, [], 1, 4000),
  scenario('5 KB body, 3 recipients, Unicode names', { text: paragraph.repeat(80), to: [{ email: 'a@example.test', name: '読者 🌍' }, { email: 'b@example.test' }, { email: 'c@example.test', name: 'Café' }], subject: 'Résumé 界🌍 notes' }, [], 1, 2000),
  scenario('50 KB attachment', { text: paragraph.repeat(20) }, [50 * 1024], 1, 1000),
  scenario('1 MiB attachment', {}, [1024 ** 2], 1, 60),
  scenario('3.6 MiB attachment (4.9 MiB message)', {}, [3.6 * 1024 ** 2 | 0], 1, 12),
  scenario('linked HTML body 20 KB, 2 files', { text: paragraph.repeat(300), html: `<p>${paragraph.repeat(300).replaceAll('\n', '<br>')}</p>` }, [20_000, 3_000], 2, 300),
];

function once(s: Scenario): void {
  const builder = defaultMimeBuilders().get(s.version)!;
  builder.encodedSize(s.message);
  const parts = async (i: number) => s.parts[i];
  // build and request are async only through the part reader, which is already resolved.
  pending.push(builder.build(s.message, parts), builder.request(s.message, parts));
}
let pending: Promise<unknown>[] = [];

async function round(s: Scenario, flag: 'on' | 'off'): Promise<number> {
  enableRustSendMime(flag);
  for (let i = 0; i < Math.ceil(s.iterations / 10); i++) { once(s); await Promise.all(pending); pending = []; }
  const start = process.cpuUsage();
  for (let i = 0; i < s.iterations; i++) { once(s); await Promise.all(pending); pending = []; }
  const used = process.cpuUsage(start);
  return (used.user + used.system) / s.iterations;
}
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1];

console.log('scenario'.padEnd(46), 'TS µs'.padStart(10), 'Rust µs'.padStart(10), 'ratio'.padStart(8));
const calls = rustStats.mimeCalls;
for (const s of scenarios) {
  const ts: number[] = [], rs: number[] = [];
  for (let i = 0; i < 7; i++) { ts.push(await round(s, 'off')); rs.push(await round(s, 'on')); }
  const [a, b] = [median(ts), median(rs)];
  console.log(s.name.padEnd(46), a.toFixed(1).padStart(10), b.toFixed(1).padStart(10), `${(b / a).toFixed(2)}x`.padStart(8));
}
if (rustStats.mimeCalls === calls) throw new Error('the Rust module answered nothing');
