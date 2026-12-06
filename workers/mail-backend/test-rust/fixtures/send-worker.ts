import rustMime from '../../src/rust/riaklo_mail_parse.wasm';
import { defaultMimeBuilders, type SendMimeMessage } from '../../src/mailbox-send-mime.ts';
import { enableRustSendMime, installRustMime, rustStats } from '../../src/rust-mime.ts';

// The Worker entry's wiring (src/entry.ts) around the mailbox send builders, for the workerd test.
installRustMime(rustMime);

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, '0')).join('');

export default {
  async fetch(request: Request, env: { MAIL_RUST_SEND_MIME?: string }): Promise<Response> {
    enableRustSendMime(env.MAIL_RUST_SEND_MIME);
    const attachment = new Uint8Array(await request.arrayBuffer());
    const message: SendMimeMessage = {
      messageId: '<send_001@example.test>', boundary: '=_km_send_001', date: Date.UTC(2026, 0, 2, 3, 4, 5),
      from: { email: 'sender@example.test', name: 'Café' }, replyTo: [{ email: 'replies@example.test' }],
      to: [{ email: 'reader@example.test', name: '読者 🌍' }], cc: [], bcc: [{ email: 'hidden@example.test' }],
      subject: 'Résumé 界', text: 'Hello, reader!\nSecond line.', html: '<p>Hello, <b>reader</b>!</p>',
      attachments: [{ name: 'résumé.bin', type: 'application/octet-stream', size: attachment.byteLength }],
      inReplyTo: '<parent@example.test>', references: '<root@example.test> <parent@example.test>',
    };
    const parts = async () => attachment as Uint8Array<ArrayBuffer>;
    const out: Record<string, unknown> = {};
    for (const version of [1, 2]) {
      const builder = defaultMimeBuilders().get(version)!;
      const built = await builder.build(message, parts);
      const sent = await builder.request(message, parts);
      out[`v${version}`] = {
        size: builder.encodedSize(message), length: built.byteLength, digest: hex(await crypto.subtle.digest('SHA-256', built)),
        request: { ...sent, attachments: sent.attachments?.map(({ content, ...rest }) => ({ ...rest, length: (content as Uint8Array).byteLength })) },
      };
    }
    return Response.json({ out, calls: rustStats.mimeCalls, failure: rustStats.failure ?? null });
  },
};
