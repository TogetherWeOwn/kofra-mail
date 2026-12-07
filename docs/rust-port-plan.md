# Rust port plan

Owner decision (2026-12-05): Riaklo Mail is part of the Riaklo suite, so its back end moves to Rust on
the shared Riaklo core, with SvelteKit/Svelte 5 for the web app. Today the repository is TypeScript.
This plan orders the port into small slices that each ship through the normal release gate while
production stays unaffected.

## Ground rules

- **Production does not change until a flag says so.** Every slice ships default OFF behind its own
  flag and behaves byte-identically when off. `MAIL_DEPLOY=on` makes every merge to `main` a
  production release, so a slice is a no-op in production until its flag is set in a later, separate
  production change.
- **One slice, one PR, at most about 400 changed items** (generated or vendored data counts as one
  item). A slice that does not fit is split before it starts.
- **The existing TypeScript tests are the spec.** A slice is done when its Rust path passes the same
  fixtures and the differential test shows identical output from both implementations. The TypeScript
  is deleted only in a final cleanup slice, after the flag has been on in production long enough to
  show no regression.
- **Names:** crates are `riaklo-mail-*`, packages `@riaklo/mail-*`. Nothing new is named after the
  old product. The product name is read from `APP_NAME` where it is shown.
- **Data stays where it is.** The Durable Object script `mail-backend`, the classes `Mailbox`,
  `Sweeper` and `SendQuota`, and the migration tags `v1` and `send-quota-v1` never change. No slice
  adds, renames or deletes a Durable Object class or a migration, and no slice changes a stored
  schema. Rust reads and writes the tables `mailbox-schema.ts` already defines.
- **Synthetic mail only.** Fixtures, fuzz corpora and test sites hold no real mail. Test sites are
  `ts-kofra-mail-<key>-<role>` on `workers.dev` only.

## Inventory

Line counts are of non-test sources on `main` at the start of the port.

| Area | Files | Lines | What it does |
|---|---|---|---|
| `workers/mail-backend/src` | 65 | ~17,200 | Mailbox, Sweeper and SendQuota Durable Objects, queue consumers, HTTP API, send path, recovery |
| `workers/mail-content` | 15 | ~2,900 | Content origin: HTML sanitiser, CSS, URLs, tokens, image proxy, file-link page |
| `workers/mail-send` | 1 | ~140 | Send consumer, deployed only by the Sender allow-list workflow |
| `workers/mail-observability` | 1 | ~20 | Private collector |
| `packages/mail-core` | 2 | ~1,250 | Observability helpers, in-memory service fake |
| `packages/link-storage` | 10 | ~1,250 | File-link credentials and storage |
| `contracts/mail-api` | 10 | ~2,500 | Wire types, limits, threading headers |
| `apps/web` | 26 | ~2,500 | SvelteKit app (stays; moves to Svelte 5 conventions separately) |

`mail-backend/src` by role (lines):

- **Parsing layer (slice 1):** `postal-mime-entities` 2,279, `bounded-mime` 1,041, `html-chunks` 403,
  `parse-mail` 307, `html-to-text` 278, `mail-text` 66. About 4,400 lines, of which 2,230 are the
  entity table. The only third-party code they use is `postal-mime` 2.7.6 and `htmlparser2` 12.0.0,
  both pinned.
- **Mailbox storage:** `mailbox-do` 1,794, `mailbox-index` 1,185, `mailbox-schema` 239,
  `mailbox-recovery` 607, `mailbox-timers` 171, `mailbox-links` 147, `mailbox-upload` 131,
  `mailbox-cases` 64, `mailbox-expiry` 77.
- **Send path:** `mailbox-send-dispatch` 1,207, `mailbox-send` 968, `send-mime` 449,
  `send-consumer` 332, `mailbox-send-store` 277, `send-quota` 267, `mailbox-send-mime` 137, plus
  small send helpers (`send-*`, `mailbox-send-*`, `outbox`, `reconcile-send-results`).
- **HTTP API and Worker entry:** `mailbox-api*` (~1,000), `internal-handoff` 347, `worker` 206,
  `admin`, `content-lookup`, `link-*`, `file-links`.
- **Storage client and plumbing:** `kofra` 176 (the TypeScript S3 client), `mail-objects`,
  `mail-journal`, `journal-backup`, `sweep-ledger` 418, `alerts`, `mail-alerts`, small helpers.

## How Rust runs in Workers

Two approaches, used in this order.

1. **Wasm module called from the TypeScript Worker (slices 1 to 5).** The Rust crate compiles to
   `wasm32-unknown-unknown` with a raw C ABI (`rmp_alloc`, `rmp_free`, a function per operation, and
   a result slot; see `crates/riaklo-mail-parse/src/abi.rs`). It uses no generated glue, so the
   toolchain is `cargo` only and the module stays small. The Worker imports the `.wasm` file as a
   compiled module and instantiates it synchronously. The TypeScript Worker, its Durable Object
   classes, queues and cron stay exactly as they are; only the pure function behind a flag changes.
   Strings cross as UTF-16 code units, as JavaScript holds them, so a lone surrogate behaves as it
   does today.
2. **Whole-Worker replacement with workers-rs (slices 6 and 7).** Once the logic is in Rust and
   proven under flags, the Worker entry, queue handlers and Durable Object classes move to
   `workers-rs`. The deployed script keeps the name `mail-backend`, the classes keep their names, and
   the migration list is untouched, so Durable Object data and bindings from `mail-send`, web and
   content keep working. Rust reads the existing SQLite tables; it never creates a new class. This is
   done one class at a time, behind a flag, with the previous version one rollback away.

A third option, a new Rust Worker beside the TypeScript one, is rejected: it needs new Durable Object
classes or cross-script bindings, which would orphan production data.

## Reusing the shared core

Mail uses the Riaklo core (`TogetherWeOwn/riaklo`) as a versioned dependency and never copies its
code:

```toml
kofra-s3   = { git = "https://github.com/TogetherWeOwn/riaklo.git", tag = "kofra-s3-v0.1.0", features = ["workers"] }
suite-core = { git = "https://github.com/TogetherWeOwn/riaklo.git", tag = "suite-core-v0.1.1" }
```

- **Slice 1 to 4 need no core crate**: they are pure and stateless.
- **The Kofra S3 client** replaces `src/kofra.ts` and the object helpers from slice 5, where Rust first
  touches member objects. Mail is a normal Kofra customer: its own account and keys, no other store.
- **`suite-core`** is added when a slice needs accounts, entitlements or billing. Mail calls the
  account API over HTTP or the pinned crate, and does not reimplement either.
- Core upgrades are tag bumps in their own PR. A needed core change is made in the core repository
  and tagged first.

## Slices

Each slice lists the spec (existing tests and fixtures), the flag, and the rollback. The generic
rollback is: set the slice flag to `off` (a Worker variable, one production config change) and the
TypeScript path runs again, since it was never removed. Slice 0 and slice 1 have been scoped to the
detail below; later slices are re-scoped when they start.

### Slice 0: plan and scaffold (PR 1)

Cargo workspace, `riaklo-mail-parse` crate with the ABI only, the `rust-mime` CI job
(`cargo fmt --check`, `clippy -D warnings`, `cargo test`, wasm build, size budget, TypeScript
differential tests) required by `Check`, and this plan. No Worker change; production unaffected.

### Slice 1: the parsing layer

Spec: `test/parse-mail-equivalence.test.ts` (23 named edge cases and 200 seeded messages from
`test/fixtures/mail-corpus.ts`), `test/parse-mail-text-equivalence.test.ts` (80 seeded messages, the
format=flowed, calendar and `<hr>` cases), `test/parser-bounds.test.ts`, `test/mime-parser-cpu.test.ts`,
`test/html-chunks.test.ts`, `test/html-to-text.test.ts`, `test/mail-text.test.ts`, and the memory
harness `test/memory/parse-mail-memory.test.ts`. PR #58's header and multipart work bounds
(`HEADER_LIMITS`, `MAX_MIME_PARTS`) are part of the contract and are kept unchanged.

Flag: `MAIL_RUST_PARSE` (`off` by default; only `on` enables it).

Sub-slices, because the whole layer exceeds one PR:

- **1a: `postal-mime-entities` + `html-to-text`** (pure string functions; implemented in PR 2, with
  the flag wiring). The Rust entity table is generated from the TypeScript table at build time
  (`build.rs`), so there is one source of truth. Differential tests (`test-rust/html-to-text.test.ts`):
  seeded fuzzers run through Rust, PostalMime 2.7.6 and the TypeScript port, with identical output
  required (about 809,000 cases, all 2,231 entity names in four forms, plus linear-time checks on
  2 MiB inputs). `test-rust/parse-mail.test.ts` runs the 23 edge cases and the 200-message corpus
  through `parseMail` with the flag on and off, and `test-rust/workerd.test.ts` runs the bundled Worker
  in workerd and checks the module is called only when `MAIL_RUST_PARSE=on`.
- **1b: `html-chunks` + `mail-text`** (a streaming HTML tokenizer with htmlparser2 12.0.0's event
  stream for the events the readers use, and the 64 KiB index-body cap). Differential tests:
  `html-chunks.test.ts` and `mail-text.test.ts` cases through both.
- **1c: `bounded-mime` + `parse-mail`** (a PostalMime 2.7.6-compatible bounded parser, the header and
  multipart bounds, the address checks, attachment measuring). Differential tests:
  `parse-mail-equivalence`, the text-equivalence corpus and `parser-bounds` through both, plus the
  memory harness limits. This is the largest part and may split again by header, structure and body.

The compiled module is committed at `workers/mail-backend/src/rust/riaklo_mail_parse.wasm`, so the
production deploy job needs no Rust toolchain. `tools/rust-mime/build-wasm.sh` rebuilds and copies it;
the `rust-mime` CI job runs the same script and fails if the committed file changes. The script remaps
the std library source path, which otherwise differs between a machine with `rust-src` and one
without, so the output is the same on every machine. Wasm memory never shrinks and the module's peak
is up to about 21 times its input, so a part over 128 Ki code units stays on the TypeScript path; a
trap in the module also falls back to it and retires the instance. Raising the cap needs the memory
harness run with the flag on. The flag is read in the Mailbox constructor and is not in
`tools/production-config/generate.mjs`, so production leaves it unset (off) until a later change
sets it.

Wiring (in the first sub-slice that is called from the Worker): the TypeScript calls the Rust function
only when `MAIL_RUST_PARSE === 'on'`; otherwise it runs the same TypeScript as today. This touches the
production parse path, so wiring PRs are risk tier T0.

Rollback: flag `off`.

### Slice 2: outbound MIME

`send-mime.ts` (449), `mailbox-send-mime.ts` (137). Spec: `send-mime.test.ts`,
`send-mime-v1-equivalence.test.ts` (corpus digest), `send-mime-memory.test.ts`,
`mailbox-send-mime.test.ts`, and the `send-mime-*.eml` and reference fixtures. Flag
`MAIL_RUST_SEND_MIME` (`off` by default; only `on` enables it). Sending is gated on launch approval,
so the flag stays off until it is lifted.

Implemented in one PR, in the crate and wasm module of slice 1 (ABI version 2, one new module in
`crates/riaklo-mail-parse/src/send_mime.rs`, no new binding and no new Worker):

- **What runs in Rust:** `planV1` and everything it calls (address and header validation, RFC 2047
  words, header folding, RFC 2231 filenames, quoted-printable against base64, the linked
  `multipart/alternative` layout, threading headers, the `Date:` header, the size and the size
  limit), the `cleanMimeMessageV1` cleaning of `mailbox-send-mime.ts`, and the 76-column base64 of
  attachments. A rejected input fails with the same `SendMimeError` (code, field, limit) or
  `SendMimeInvariantError` message, in the same order.
- **What stays in TypeScript:** the public API and error classes (`send-mime.ts`,
  `mailbox-send-mime.ts`), the async part reader (an attachment is read, encoded in 114 KiB chunks
  and released before the next, so the memory bound of the memory harness holds), and the structured
  provider request object. The limits (`LIMITS`) are passed with each call, so one source of truth.
- **Flag wiring:** `Mailbox` reads `env.MAIL_RUST_SEND_MIME` in its constructor, next to
  `MAIL_RUST_PARSE`. Off, with no module, an input the Rust encoder does not take (a field that is
  not the documented type), a request over 1 MiB (`RUST_MAX_SEND_BYTES`; the module's peak was
  measured at about 11 times the request) or a trap in the module, the TypeScript runs exactly as
  before. The flag is not in `tools/production-config/generate.mjs` and not in a `wrangler.jsonc`, so
  production leaves it unset (off).
- **Differential tests** (`test-rust/send-mime.test.ts`, 280,000+ cases): every case runs through
  both implementations in one process and must agree on bytes, sizes, request and the exact error.
  Generated inputs cover the direct builder (40,000), the mailbox adapter with dirty legacy data
  (20,000), header folding, encoded-word and filename boundaries at every length, the text-part
  quoted-printable or base64 choice near break-even, attachment sizes around the chunk, and the
  frozen v1 corpus digest. The existing TypeScript tests are the spec for the Rust path too:
  `npm run test:rust` also runs `send-mime.test.ts`, `send-mime-v1-equivalence.test.ts`,
  `send-mime-memory.test.ts` and `mailbox-send-mime.test.ts` unchanged with the flag on (the two
  `TextEncoder.encodeInto` mock cases are skipped there, since the Rust writer never calls it).
  `test-rust/send-workerd.test.ts` runs the bundled Worker in workerd and checks the module is called
  only when `MAIL_RUST_SEND_MIME=on`.
- **Cost:** `tools/rust-mime/bench-send-mime.ts` prints the CPU per message of both paths; the
  wasm size and the numbers are in the PR.

Rollback: flag `off`.

### Slice 3: wire contract and small pure helpers

`contracts/mail-api` wire types and limits as Rust types with serde, checked against the TypeScript
types by round-tripping fixtures written in that slice (`contracts/mail-api/src` has none yet); `bytes`, `object-key`, `mailbox-name`,
`link-values`, `auth-verdict`, `send-result-backoff`. Spec: `contracts/mail-api/src/*.test.ts` and the
matching backend unit tests. Flag `MAIL_RUST_CONTRACT`.

Landed (flag off, unset in every environment). The contract is the `riaklo-mail-contract` crate (serde
types, limits, error codes, route table, header helpers). It is checked against the TypeScript by golden
JSON that `contracts/mail-api/src/rust-fixtures.test.ts` generates from typed fixtures
(`REGENERATE_FIXTURES=1` rewrites `contracts/mail-api/fixtures/*.json`), and `cargo test` replays them.
The six helpers are in `riaklo-mail-parse` and checked against the real TypeScript by differential
tests. Only `authVerdict`, `parseObjectKey`/`isObjectDigest` and the link-value checks are wired, through
a separate lazily loaded instance (`rust-contract.ts`) with a TypeScript fallback. `mailboxName` and
`bytes` are shared with workers that do not carry the module, and `send-result-backoff` is not wired
either, so they stay on TypeScript. `rmp_auth_verdict` answers only when the two domains are the same units or both ASCII; any other
comparison is left to the TypeScript, because Unicode lower-casing (Final_Sigma, newly assigned letters)
differs between ICU and Rust versions. The flag is read by the Mailbox constructor only, so with it on
the helpers use Rust only in isolates that have built a Mailbox, as with `MAIL_RUST_PARSE`.

### Slice 4: content origin helpers

`workers/mail-content`: `sanitise`, `css`, `urls`, `tokens`, `mime-budget`. Spec: `sanitise.test.ts`,
`tokens.test.ts`, `mime-budget.test.ts`, the `corpus` fixtures. A security-boundary slice: T0 with a
security review. Flag `MAIL_RUST_CONTENT`, default off and unset in every environment.

Shape: a new crate, `crates/riaklo-mail-content` (one wasm module for the five helpers, so the
`riaklo-mail-parse` module that mail-backend loads does not grow), committed at
`workers/mail-content/src/rust/riaklo_mail_content.wasm` and rebuilt by `tools/rust-mime/build-content-wasm.sh`
(CI diff-checks it). `entry.ts` installs the module and enables it from the exact value `on`; each TS helper
asks `withRust` first and runs the unchanged TypeScript when the flag is off or a call traps.

- `sanitise`: the same two passes as the TypeScript, on `lol_html` (the engine behind workerd's `HTMLRewriter`), in strict
  mode with the TypeScript's memory limits. Parse and memory errors map to `ambiguous_markup`, an output-limit abort to
  `output_too_large`. URL checks use the `url` crate (WHATWG). It is stricter than Node 24's parser on a few exotic hosts
  (newer Unicode tables); the host check rejects every code point Node rejects, so Rust never admits a link the
  TypeScript drops. The differential test lists the count of such cases.
- `tokens`: the HMAC stays in WebCrypto, so the signing key never enters wasm memory. Rust owns the token format, the claims
  validation (as `JSON.parse` reads them), the canonical payload and the time rules; `rust-tokens.ts` keeps the
  JS-object handling. What is signed and checked is always rebuilt in TypeScript from the token's own text: a mint signs the
  module's payload only if it equals `JSON.stringify` of the claims (else the TypeScript path runs), and a check compares the
  token's decoded payload segment with the text the module parsed. `rustTokenStats.fallbacks` counts every time the TypeScript
  had to finish; the fuzzers assert it stays 0.
- `mime-budget`: the deterministic admission queue is a Rust state machine; the TypeScript shell keeps Promises, timers
  and `AbortSignal`. The choice is latched at the isolate's first reservation so accounting never splits. The sanitiser,
  tokens and budget share one wasm instance, and a trap in any of them retires it; a new instance starts with no budget
  state, so the shell compares the instance generation before every call and, on a change, fails the queued waiters with
  `MimeBusy` and hands the budget to the TypeScript.
- Memory: wasm memory never shrinks, so one sender's worst message would set the module's size for the isolate's life.
  Inputs over `RUST_MAX_UNITS` (256 Ki UTF-16 units) stay on the TypeScript path, and so does a `fillRefs` page longer than
  3 Mi units (the module works the length out first, each distinct marker once, and builds nothing over the cap).
  `test-rust/memory.test.ts` runs the inputs that grow the module most at those caps and holds it to
  `RUST_MAX_MEMORY_BYTES` (24 MiB; the worst measured is about 19 MiB).
- Tests (`npm run test:rust -w @riaklo/mail-content`, CI job `rust_content`): the sanitiser runs in workerd (Miniflare) and
  compares the two implementations inside one Worker; urls, css and tokens run in Node and tokens also in workerd;
  all with seeded fuzzers on top of the `corpus` vectors and the edge cases of the spec tests.

### Slice 5: mailbox index and the Kofra S3 client

`mailbox-schema`, `mailbox-index`, `mailbox-recovery`, `mail-objects`, and the S3 calls through the
core `kofra-s3` crate instead of `kofra.ts`. Spec: `mailbox*.test.ts`, `mail-http*.test.ts`,
`internal-delivery*.test.ts`, `recovery-worker.test.ts`. Runs inside the existing Durable Object
classes, which stay TypeScript shells that call the wasm module. The core `kofra-s3` crate's
`workers` feature is built on workers-rs and needs wasm-bindgen glue and async `fetch`, which the raw
C ABI module of approach 1 cannot provide. When this slice is scoped it picks one of: keep the S3 I/O
in TypeScript and move only request building and signing into Rust; do this slice on approach 2
(workers-rs); or accept wasm-bindgen for this module and re-set its size budget. Needs a data and member-content
check from the Privacy & Legal Officer before the flag is turned on. Flag `MAIL_RUST_INDEX`.

### Slice 6: send path

`send-consumer`, `mailbox-send*`, `send-quota`, the `mail-send` Worker. Spec: `mail-send*.test.ts`,
`send-*.test.ts`, `sweep-send.test.ts`. First slice that may use whole-class replacement with
workers-rs (`SendQuota`). Deploys only through the Sender allow-list workflow where it touches
`mail-send`.

### Slice 7: Worker entry, HTTP API, queues and remaining Durable Objects

Replace `worker.ts`, `mailbox-api*`, `internal-handoff`, `deliver`, the queue handlers and the
`Mailbox` and `Sweeper` classes. Script name, class names and migration tags unchanged. Then the
cleanup slice removes the TypeScript that no flag can reach.

## Per-slice checklist

1. Differential test through both implementations, with a count of cases run, in the PR attestation.
2. `cargo fmt --check`, `cargo clippy -- -D warnings`, `cargo test --locked`, wasm build, size budget.
3. Flag defaults `off` in `wrangler.jsonc` and in the production config generator; a test proves that
   with the flag off the Worker runs the TypeScript path only.
4. Staging proof on a test site `ts-kofra-mail-<key>-<role>` with the flag `on`, synthetic mail only.
5. Risk tier: T0 when the PR touches the production parse path, deploy workflows or Worker config
   (even with the flag off, because the merge deploys); otherwise T1.
6. Release through the §2 step 8 gate, watched for at least 30 minutes, including the first run of
   each scheduled job.

## Size and cost

The wasm module has a budget in `ci.yml` (`WASM_BUDGET_BYTES`, 256 KiB to start) so growth is a
deliberate decision (slice 1: 91 KB; with slice 2: 146 KB). The module runs in the existing Worker isolate, so a call costs a memory copy
in and out of linear memory and no extra request. Slice 1 adds no new bindings, no new Worker, and
no Durable Object change.

Slice 4's module (about 850 KB; budget 896 KiB) is imported by the content Worker's entry, so it is in the bundle and
compiled at startup even with `MAIL_RUST_CONTENT` off; instantiation is lazy and a request with the flag off never reaches it.

## Privacy

Parsing handles member mail content. In slices 1 and 4 Rust touches member mail only when `MAIL_RUST_PARSE` or `MAIL_RUST_CONTENT` is `on`, and production leaves both off (the production config generator emits neither, and a test pins that), so no new
Privacy & Legal Officer check is needed beyond this note in the queue row. The check is needed
before any flag that moves member data through Rust is turned on in production. Slice 2 is the same:
outbound MIME handles recipients, bodies and attachments of member mail, in Rust only while
`MAIL_RUST_SEND_MIME` is `on`; production leaves it unset and sending itself stays gated on launch
approval, so the check comes before that flag is set.
