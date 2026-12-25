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

`checkLinkLocation` writes probe objects and multipart uploads named `link-probe-<nonce>`. If its process is stopped, only a stored record can find them.

- **Record.** Before a create or a credential rotation writes to the bucket, mail-web saves a `link_probes` row with the location, the recovery time and the new write credential, sealed under `LINK_CRED_KEK`. If the row cannot be saved, the request answers `unavailable` and nothing is written.
- **Clear.** The check deletes the row once it knows nothing is left. After a lost reply, or a 404 to the Complete request, it keeps the row, because the provider may have applied that write or still can. The cleanup inside the request stops after 10 seconds in total, and the row leaves the rest to the cron.
- **Recover.** From about 10 minutes after the check started, mail-backend's cron removes that probe's three keys and their uploads, then the row. It needs `MAIL_BACKEND_ENABLED=on` and `LINK_CRED_KEK`, but not the upload or link sweep flags. Each run takes at most 12 rows. If the provider answers `NoSuchBucket`, nothing is left to remove and the row goes too. A failed row waits 5 minutes, then twice as long each time, up to 6 hours.
- **Alert.** A row still failing after 24 hours raises `delete_failed` with the nonce as its key. Usually the write key was revoked, or cannot list, read or delete. Restore that key's access and the next try finishes. Otherwise remove `link-probe-<nonce>`, `link-probe-<nonce>-r`, `link-probe-<nonce>-mp` and any upload for the last one from the bucket by hand, including old versions, and only then delete the row.

### The deploy check

`node tools/link-storage-check/cli.ts` runs the same check without a database, so it passes no `journal` and its own cleanup has no total time limit. If it is killed, its probe stays: up to two objects of one byte and one open upload, with keys that hold no customer data. Until that changes, look for `link-probe-` keys and uploads older than 15 minutes after a killed run.

Proposal, not built: let the bucket be the record. Derive the CLI's nonce from the location's fingerprint instead of random bytes, and have each run first remove the leftovers of that nonce with `recoverLinkProbe`, using the write credential it already has. That needs no disk, database or new secret. Two conditions come with it. Runs for one location must not overlap, and a location taken out of `LINK_LOCATIONS` after a killed run needs one last cleanup.

## Writing references to a location

Every writer of a reference to a location (links, pending deletes, draft attachments, unfinished uploads) must require `state = 'active'` in the same statement, or a delete can race it.

## Rotating the KEK

1. Add a new version to `LINK_CRED_KEK` and switch `current` to it.
2. Deploy. Link uploads and the link sweeper rewrap each write credential they open under the new version; the content lookup never rewraps.
3. Run `MailAdmin.rewrapLinkCredentials(100, next)`, passing back each answer's `next`, until `next` is null. Values it cannot open are counted in `failed` and left in place.
4. Remove the old version only when `MailAdmin.linkCredentialKeyVersions()` no longer lists it. A probe waiting for recovery keeps its version listed until the cron next tries it, which reseals it. A create fingerprint keeps its version listed for the idempotency retention plus 5 minutes after its last create, so this is at least a day after step 1.
