import rustModule from '../../src/rust/riaklo_mail_parse.wasm';
import { authVerdict } from '../../src/auth-verdict.ts';
import { isLinkFileName, isLinkHost, isLinkUploadId } from '../../src/link-values.ts';
import { isObjectDigest, parseObjectKey } from '../../src/object-key.ts';
import { enableRustContract, installRustContract, rustContractStats } from '../../src/rust-contract.ts';

// The Worker entry's wiring (src/entry.ts, mailbox-do.ts) around the helpers, for the workerd test.
installRustContract(rustModule);

const DIGEST = '0123456789abcdef'.repeat(4);
const KEYS = [`raw/${DIGEST}/01KBN8ZJ7G0000000000000000`, `att/${DIGEST}/01KBN8ZJ7G0000000000000000`, `raw/${DIGEST}/01KBN8ZJ7G0000000000000000\n`, `raw/${DIGEST}/8000000000000000000000000A`,
  `raw/${DIGEST}/01KBN8ZJ7G0000000000000000/x`, `raw/${DIGEST.toUpperCase()}/01KBN8ZJ7G0000000000000000`, 'raw', ''];
const HOSTS = ['files.example.test', 'a.b', 'a', 'A.b', 'a.1', `${'a'.repeat(64)}.test`, 'x.y.z.example.test', '', 'a..b'];
const NAMES = ['report.pdf', '', 'a/b', 'a\\b', 'a\u0001b', 'café', 'a'.repeat(255), 'a'.repeat(256), '€'.repeat(85), '\ud800', '\u{1f600}'.repeat(64)];
const IDS = ['0123abcd-4567-89ab-cdef-0123456789ab', '0123ABCD-4567-89AB-CDEF-0123456789AB', '', 'not-an-id', '0123abcd-4567-89ab-cdef-0123456789ab\n'];
const AUTH: Array<[string | null, string, boolean]> = [
  ['mx.example; dmarc=pass header.from=example.test', 'alice@example.test', true],
  ['mx.example; dmarc=pass header.from=other.test', 'alice@example.test', true],
  ['mx.example; dmarc=fail header.from=example.test', 'alice@example.test', true],
  ['mx.example; dmarc=none', 'alice@example.test', true],
  ['mx.example; spf=pass', 'alice@example.test', true],
  [null, 'alice@example.test', true],
  ['', 'alice@example.test', true],
  ['mx.example; dmarc=pass header.from=example.test', 'a@example.test, b@example.test', true],
  ['mx.example; dmarc=pass header.from=example.test', 'alice@example.test', false],
  ['mx.example; DMARC=PASS HEADER.FROM=EXAMPLE.test', 'alice@example.TEST', true],
  ['mx.example; dmarc=internal', 'alice@example.test', true],
  ['dmarc=pass header.from=Σ', 'x@σ', true],
  ['dmarc=pass header.from=aΣ', 'x@aς', true],
  // Past the module's input cap, so the TypeScript answers it with the flag on.
  [`${' '.repeat(70_000)}dmarc=pass header.from=example.test`, 'alice@example.test', true],
];

function battery() {
  return {
    auth: AUTH.map(([results, from, single]) => authVerdict(results, from, single)),
    keys: KEYS.map(key => parseObjectKey(key)),
    digests: [DIGEST, `${DIGEST}\n`, ''].map(isObjectDigest),
    hosts: [...HOSTS, `${'a.'.repeat(40_000)}test`].map(isLinkHost),
    names: NAMES.map(isLinkFileName),
    ids: IDS.map(isLinkUploadId),
    notStrings: [isLinkHost(7), isLinkFileName(null), isLinkUploadId(undefined), isLinkHost({})],
  };
}

export default {
  async fetch(request: Request, env: { MAIL_RUST_CONTRACT?: string; CONTRACT_MODULE?: string }): Promise<Response> {
    if (env.CONTRACT_MODULE === 'none') installRustContract(undefined);
    const url = new URL(request.url);
    if (url.pathname === '/lowercase') {
      // Every code point, alone and next to a final sigma, through authVerdict with the flag on and off, in this runtime.
      const mismatches: string[] = [];
      const declined = new Set<number>();
      let cases = 0;
      let current = 0;
      const check = (hf: string, domain: string) => {
        const results = `dmarc=pass header.from=${hf}`;
        const from = `u@${domain}`;
        enableRustContract('on');
        const before = rustContractStats.calls;
        const rust = authVerdict(results, from);
        if (rustContractStats.calls === before) declined.add(current);
        enableRustContract('off');
        const ts = authVerdict(results, from);
        cases++;
        if (rust !== ts && mismatches.length < 20) mismatches.push(`${JSON.stringify(hf)} ${JSON.stringify(domain)}: rust ${rust}, ts ${ts}`);
      };
      // The lower-case forms of Unicode 17 (the Node that runs the test) for every code point that has one.
      for (const [cp, lower] of await request.json() as Array<[number, string]>) { current = cp; check(String.fromCodePoint(cp), lower); }
      for (let cp = 0; cp <= 0x10ffff; cp++) {
        const s = String.fromCodePoint(cp);
        current = cp;
        for (const t of [s, `aΣ${s}`, `${s}Σ`, `a${s}Σ`, `aΣ${s}b`]) { check(t, t.toUpperCase()); check(t, t.toLowerCase()); }
      }
      return Response.json({ mismatches, declined: [...declined], cases, calls: rustContractStats.calls, failure: rustContractStats.failure ?? null });
    }
    enableRustContract(env.MAIL_RUST_CONTRACT);
    return Response.json({ result: battery(), calls: rustContractStats.calls, failure: rustContractStats.failure ?? null });
  },
};
