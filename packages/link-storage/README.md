# Link storage

Where file links keep their files: any S3-compatible bucket, with no built-in provider. This package holds the location rules, the save-time and deploy-time check (`checkLinkLocation`), credential sealing and the directory rows.

## Deployment config

- `LINK_LOCATIONS` (plain variable): `{ "current": "<id>", "locations": { "<id>": { "endpoint": "https://…", "region": "…", "bucket": "…", "prefix": "", "pathStyle": true } } }`. An id is permanent: a changed location is a new id, and the old id stays until its links are gone. A later use of an id with other fields is refused.
- `LINK_READ_CREDENTIALS` and `LINK_WRITE_CREDENTIALS` (secrets): `{ "<id>": { "accessKeyId": "…", "secretAccessKey": "…" } }`, a read-only and a read-write key per location. `LINK_SECRET_BINDINGS` in `src/secrets.ts` says which Worker binds which; `node tools/link-storage-check/cli.ts` checks both at deploy time.
- `LINK_CRED_KEK` (secret): `{ "current": "<version>", "keys": { "<version>": "<base64 of 32 bytes>" } }`. Generate each key with `openssl rand -base64 32`, pipe the JSON to `wrangler secret put` on stdin, never in argv, and keep an escrow copy. It seals workspace override credentials.
- `LINK_REFUSED_ZONES` (mail-web, plain variable): a JSON array of the deployment's own zones. Overrides may not point at them; without it, overrides cannot be saved.

## What the check cannot see

The check only sees the probe key on the S3 endpoint, so a bucket policy that makes other keys public goes unnoticed: a location must be private as a whole. **Cloudflare R2** answers 400 to every unsigned S3 request and is made public only through an r2.dev address or a custom domain. Before using an R2 bucket, confirm in the dashboard that r2.dev access is off and it has no public custom domain.

## Cleaning up after a stopped check

`checkLinkLocation` writes probe objects and multipart uploads named `link-probe-<nonce>`. If its process is stopped, only a stored record can find them. A caller that passes `journal` must:

1. In `record`, store the probe and the write credential, sealed for that nonce, and resolve only once both are durable. The check writes nothing before that. If `record` fails, the check rejects with that error.
2. In `clear`, delete the row. The check calls it only when it knows nothing is left. After a lost reply it keeps the row, because the provider can still apply that write.
3. After `recoverAfter`, call `recoverLinkProbe` for each stored row from a scheduled job, and delete the row only when it returns `true`. It can be stopped and repeated. It touches only that probe's three keys.

Keep the row, and the KEK version that sealed it, until then. If the credential is revoked first, recovery keeps returning `false` and an operator must remove the probe. No caller passes `journal` yet, so a stopped check can still leave its probe behind.

## Writing references to a location

Every writer of a reference to a location (links, pending deletes, draft attachments, unfinished uploads) must require `state = 'active'` in the same statement, or a delete can race it.

## Rotating the KEK

1. Add a new version to `LINK_CRED_KEK` and switch `current` to it.
2. Deploy. Link uploads and the link sweeper rewrap each write credential they open under the new version; the content lookup never rewraps.
3. Run `MailAdmin.rewrapLinkCredentials(100, next)`, passing back each answer's `next`, until `next` is null. Values it cannot open are counted in `failed` and left in place.
4. Remove the old version only when `MailAdmin.linkCredentialKeyVersions()` no longer lists it. A create fingerprint keeps its version listed for the idempotency retention plus 5 minutes after its last create, so this is at least a day after step 1.
