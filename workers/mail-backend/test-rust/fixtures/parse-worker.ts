import rustMime from '../../src/rust/riaklo_mail_parse.wasm';
import { parseMail } from '../../src/parse-mail.ts';
import { enableRustMime, installRustMime, rustStats } from '../../src/rust-mime.ts';

// The Worker entry's wiring (src/entry.ts) around parseMail, for the workerd test.
installRustMime(rustMime);

export default {
  async fetch(request: Request, env: { MAIL_RUST_PARSE?: string }): Promise<Response> {
    enableRustMime(env.MAIL_RUST_PARSE);
    const raw = new Uint8Array(await request.arrayBuffer());
    const { attachments, ...rest } = await parseMail(raw, request.headers.get('x-raw-key')!, true);
    return Response.json({ rest, rows: attachments.map(({ external, ...row }) => ({ ...row, stored: external !== null })), calls: rustStats.calls, failure: rustStats.failure ?? null });
  },
};
