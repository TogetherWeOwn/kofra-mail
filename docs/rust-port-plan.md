# Rust port plan

Owner decision (2026-12-05): Riaklo Mail is part of the Riaklo suite, so its back end moves to Rust on the shared Riaklo core, with SvelteKit and Svelte 5 for the web app. The port ships in small slices. Each slice goes through the normal release and leaves production unchanged until its flag is set.

## Ground rules

- **Production does not change until a flag says so.** Every slice ships behind its own `MAIL_RUST_*` flag, which only the exact value `on` enables. No checked-in or generated configuration sets one; `tools/production-config/generate.test.mjs` fails if any does. Turning a flag on is a later, separate production change.
- **The existing TypeScript tests are the spec.** A slice is done when its Rust path passes the same fixtures and a differential test shows identical output from both implementations, with the count of cases in the PR. The TypeScript is deleted only in a final cleanup slice, after the flag has been on in production long enough to show no regression.
- **One slice, one PR, at most about 400 changed items.** Generated or vendored data counts as one item. Split a slice that does not fit before it starts.
- **Data stays where it is.** The script `mail-backend`, the classes `Mailbox`, `Sweeper` and `SendQuota`, and the migration tags never change. No slice changes a stored schema. Rust reads and writes the tables `mailbox-schema.ts` already defines.
- **Names.** Crates are `riaklo-mail-*` and packages `@riaklo/mail-*`. Nothing new is named after the old product.
- **Synthetic mail only** in fixtures, fuzz corpora and test sites.
- **Privacy.** Rust touches member mail only while a flag is `on`. A flag that moves member data through Rust (`MAIL_RUST_PARSE`, `MAIL_RUST_SEND_MIME`, `MAIL_RUST_CONTENT`, `MAIL_RUST_INDEX`) needs evidence before it is turned on in production. The PR that turns it on must show that the published text describes what the feature does with data, that promised deletion works, and that platform terms are met. It must include proof of who receives the data, where it is stored, what is logged, and which permissions are used. The Release Reviewer checks this evidence.

## How Rust runs in Workers

1. **A wasm module called from the TypeScript Worker** (slices 1 to 5). The crate compiles to `wasm32-unknown-unknown` with a raw C ABI and no generated glue, so the toolchain is `cargo` only and the module stays small. The TypeScript Worker, its Durable Object classes, queues and cron stay as they are. Only the pure function behind a flag changes. Strings cross as UTF-16 code units, so a lone surrogate behaves as it does in JavaScript.
2. **Whole-Worker replacement with workers-rs** (slices 6 and 7). The deployed script, class names and migration list stay the same, so Durable Object data and the bindings from `mail-send`, web and content keep working. Replace one class at a time, behind a flag, with the previous version one rollback away.

A new Rust Worker beside the TypeScript one is rejected. It would need new Durable Object classes or cross-script bindings, which would orphan production data.

Two traps hold for every wasm module:

- **Wasm memory never shrinks.** One large input would set the module's size for the isolate's life, so each module refuses inputs over a cap and the TypeScript path runs instead. A trap also falls back to TypeScript and retires the instance. Raising a cap needs the memory harness run with the flag on.
- **Unicode tables differ between ICU and Rust.** Lower-casing and URL host rules can disagree on new or unusual code points. Where they can, Rust leaves the case to the TypeScript or rejects at least everything the TypeScript rejects, never less.

## Reusing the shared core

Mail uses the Riaklo core (`TogetherWeOwn/riaklo`) as a tagged git dependency and never copies its code. The Kofra S3 client (`kofra-s3`) replaces `src/kofra.ts` from slice 5. `suite-core` is added when a slice needs accounts, entitlements or billing. A core upgrade is a tag bump in its own PR. A needed core change is made and tagged in the core repository first.

## Landed slices

| Slice | Flag | What runs in Rust | PR |
|---|---|---|---|
| 0 | none | Cargo workspace, ABI, CI job | #71 |
| 1a | `MAIL_RUST_PARSE` | `postal-mime-entities`, `html-to-text` | #72 |
| 2 | `MAIL_RUST_SEND_MIME` | Outbound MIME v1 (`planV1`, cleaning, base64) | #74 |
| 3 | `MAIL_RUST_CONTRACT` | Wire contract crate, six pure helpers | #73 |
| 4 | `MAIL_RUST_CONTENT` | `sanitise`, `css`, `urls`, `tokens`, `mime-budget` in `crates/riaklo-mail-content` | #75 |

Decisions from these slices that later work must keep:

- **Outbound MIME stays byte-identical to v1.** Release reruns rebuild a send from frozen inputs and must produce the same bytes ([outbound plan](m3-outbound-plan.md), section 2.4). The differential test and the frozen v1 corpus digest prove it.
- **Token signing stays in WebCrypto.** The signing key never enters wasm memory. What is signed and checked is always rebuilt in TypeScript from the token's own text.
- **The content module loads with the content Worker.** It is compiled at startup even with `MAIL_RUST_CONTENT` off. Instantiation is lazy, so a request with the flag off never reaches it.

## Remaining slices

Each is re-scoped when it starts. Rollback is the slice flag set to `off`.

- **1b and 1c: the rest of the parsing layer.** `html-chunks` and `mail-text`, then `bounded-mime` and `parse-mail` as a PostalMime 2.7.6 compatible bounded parser. The header and multipart bounds (`HEADER_LIMITS`, `MAX_MIME_PARTS`) are part of the contract and stay unchanged. Wiring into the production parse path is risk tier T0.
- **5: mailbox index and the Kofra S3 client** (`MAIL_RUST_INDEX`). The core `kofra-s3` crate's `workers` feature needs wasm-bindgen glue and async `fetch`, which the raw ABI module cannot provide. Pick one when scoping: keep S3 I/O in TypeScript and move only request building and signing, do this slice on workers-rs, or accept wasm-bindgen for this module and reset its size budget.
- **6: send path.** The first slice that may replace a whole class with workers-rs (`SendQuota`). Where it touches `mail-send`, it deploys only through the Sender allow-list workflow.
- **7: Worker entry, HTTP API, queues and the remaining Durable Objects.** Then the cleanup slice removes the TypeScript that no flag can reach.

## Per-slice checklist

1. A differential test through both implementations, with a count of cases run, in the PR.
2. A test proves that with the flag off the Worker runs only the TypeScript path.
3. Proof on a `ts-kofra-mail-*` test site with the flag `on`, synthetic mail only.
4. Risk tier T0 when the PR touches the production parse path, deploy workflows or Worker config, even with the flag off, because the next deploy ships it. Otherwise T1.
5. After the deploy that ships it, watch production for at least 30 minutes, including the first run of each scheduled job.
