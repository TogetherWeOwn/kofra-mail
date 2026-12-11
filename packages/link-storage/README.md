# Link storage

Where file links keep their files: any S3-compatible bucket, with no built-in provider. This package holds the location rules, the save-time and deploy-time check (`checkLinkLocation`), credential sealing and the directory rows.

## Deployment config

- `LINK_LOCATIONS` (plain variable): `{ "current": "<id>", "locations": { "<id>": { "endpoint": "https://…", "region": "…", "bucket": "…", "prefix": "", "pathStyle": true } } }`. An id is permanent: a changed location is a new id, and the old id stays until its links are gone. A later use of an id with other fields is refused.
- `LINK_READ_CREDENTIALS` and `LINK_WRITE_CREDENTIALS` (secrets): `{ "<id>": { "accessKeyId": "…", "secretAccessKey": "…" } }`, a read-only and a read-write key per location. `LINK_SECRET_BINDINGS` in `src/secrets.ts` says which Worker binds which; `node tools/link-storage-check/cli.ts` checks both at deploy time.
- `LINK_CRED_KEK` (secret): `{ "current": "<version>", "keys": { "<version>": "<base64 of 32 bytes>" } }`. Generate each key with `openssl rand -base64 32`, pipe the JSON to `wrangler secret put` on stdin, never in argv, and keep an escrow copy. It seals workspace override credentials.
- `LINK_REFUSED_ZONES` (mail-web, plain variable): a JSON array of the deployment's own zones. Overrides may not point at them; without it, overrides cannot be saved.

## What the check cannot see

The check only sees the probe key on the S3 endpoint, so a bucket policy that makes other keys public goes unnoticed: a location must be private as a whole. **Cloudflare R2** answers 400 to every unsigned S3 request and is made public only through an r2.dev address or a custom domain. Before using an R2 bucket, confirm in the dashboard that r2.dev access is off and it has no public custom domain.

## Writing references to a location

Every writer of a reference to a location (links, pending deletes, draft attachments, unfinished uploads) must require `state = 'active'` in the same statement, or a delete can race it.

## Rotating the KEK

1. Add a new version to `LINK_CRED_KEK` and switch `current` to it.
2. Deploy. Link uploads and the link sweeper rewrap each write credential they open under the new version; the content lookup never rewraps.
3. Run `MailAdmin.rewrapLinkCredentials(100, next)`, passing back each answer's `next`, until `next` is null. Values it cannot open are counted in `failed` and left in place.
4. Remove the old version only when `MailAdmin.linkCredentialKeyVersions()` no longer lists it. A create fingerprint keeps its version listed for the idempotency retention plus 5 minutes after its last create, so this is at least a day after step 1.
