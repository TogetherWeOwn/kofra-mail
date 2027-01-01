# Mail API contract, version 1

This package holds the wire contract between the Riaklo Mail web app and its backend: the types (`src/wire.ts`), `MailService` (`src/service.ts`), the route table (`src/routes.ts`), the error catalogue (`src/errors.ts`), `LIMITS` (`src/limits.ts`) and the conformance suite (`src/conformance.ts`). It ships no product behaviour. Formatted bodies, attachments and the image proxy are designed in [`docs/content-origin.md`](../../docs/content-origin.md), and the send path in [`docs/m3-outbound-plan.md`](../../docs/m3-outbound-plan.md).

## 1. Decisions

1. **One port, three implementations.** `MailService` is the only interface. The in-memory fake implements it for the demo and tests. The backend serves it at `/api/v1` on the mail app host. A thin browser client implements it over HTTP. The conformance suite runs against the fake and, over HTTP in local workerd, against the backend.
2. **The session names the mailbox.** User URLs never carry a mailbox or workspace id. The server resolves the session's account user to exactly one mailbox, so a request cannot address another user's mailbox. Admin routes act only on the session's workspace.
3. **JMAP's data model, plain REST transport.** Ids are opaque. Mailbox listings, `getThread`, `getSession` and `updateThreads` carry the mailbox `state` (section 5 lists them); every change is pushed as the new `state` (section 9). Folders, labels and keywords follow Gmail and JMAP. A JMAP endpoint can be added later without changing the data.
4. **Writes are retry-safe by construction.** Batch updates use set semantics, never toggles. Creates, sends and undo require an `Idempotency-Key`. Draft writes require `If-Match`, so two tabs cannot silently overwrite each other.
5. **The app origin never renders message content.** Formatted bodies, inline images, remote images and attachment downloads come from signed, short-lived URLs on a separate content domain ([content-origin.md](../../docs/content-origin.md)). The API never returns message HTML.
6. **Drive is reached only per action.** Mail never lists a user's Drive. "Save to Drive" adds one file through Drive's private `MailSave` binding. "Attach from Drive" opens a Drive-hosted picker that returns a `pickId` for the chosen files only.

## 2. Transport

- **Base:** `https://mail.<suite-domain>/api/v1`, same origin as the app. There is no CORS: other origins are refused.
- **Bodies:** `application/json; charset=utf-8`, with camelCase field names. Uploads are the exception: the raw file is the body, with its own `Content-Type`.
- **Dates and sizes:** dates are RFC 3339 UTC strings ending in `Z`. Sizes are integers in bytes.
- **Unknown input:** an unknown request field or query parameter answers 400 `unknown_field`, so a typo never silently does nothing. Clients must ignore unknown response fields.
- **Absent values:** an optional field is omitted, never `null`. `nextCursor` is the exception: it is `null` on the last page.
- **Responses:** every response carries `X-Request-Id`. Every response sets `Cache-Control: no-store`.

## 3. Authentication and session

**The target design depends on I1** (the suite's OpenID Connect provider):
- The app signs in with authorization code plus PKCE against the account host.
- Users are keyed on `(iss, sub)`, never on email.
- The app keeps its own `__Host-` session cookie (`HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`, no `Domain`).
- The session records the account session id, the credential epoch and `auth_time`.
- The server re-checks the account session through a private service binding to the account service. The result is cached for at most 60 seconds. Back-channel logout also ends the session at once and closes its live-update sockets.

**Until I1 is live,** only two paths reach this API:
- A development session provider, accepted only on a loopback host with `MAIL_LOCAL_API=on`. The production config generator refuses `MAIL_LOCAL_API` unless it is `off`.
- The staff inbox. With `MAIL_STAFF_INBOX_ENABLED=on`, a verified Cloudflare Access identity reaches one configured mailbox over HTTPS, for the operations `staffInboxOperation` lists (`workers/mail-backend/src/staff-inbox.ts`). Sending, uploads, file links and content URLs stay off on this path.

**Rules for every request:**
- **`GET /session`** returns the user, mailbox, workspace role, `csrfToken`, `authTime`, `limits`, `features` and `state`. The client calls it first. It answers every signed-in workspace member, including one without a mailbox (then `mailbox` is absent).
- **No session or an expired session:** 401 `unauthenticated`. The client starts sign-in again. A redirect means the same: the API never redirects, but Cloudflare Access answers that way once its session has ended.
- **CSRF:** every non-GET request must send `X-CSRF-Token` with the session's token. The server also checks `Origin` against the app origin. A failed check answers 403 `csrf_failed`. The token is an HMAC of the session id, so it changes whenever the session does.
- **Mailbox binding:** the user is bound to a mailbox by the directory row created by an admin (`ownerUserId`). The server resolves the mailbox on every request, never from a cached session value, so an owner change takes effect on the next request; it also closes the previous owner's live-update sockets. If the session's user has no mailbox, every user route except `getSession` answers 403 `forbidden`; admin routes still work.
- **Mailbox ownership** follows the session across navigation. Retained searches also use independent session checks. In every view the browser sends `bound=1` and `X-Mail-Context` (the URI-encoded JSON array of user, workspace and mailbox ids) for thread lists, conversation reads, message content and attachment operations, thread updates, label lists and view counts. The server compares the header with the authenticated assignment and checks ownership again at dispatch. A missing or mismatched context on a bound request returns 403. This condition cannot grant access or replace CSRF. Older clients omit both fields. Older servers reject the unknown query parameter, so a client still open during rollback must reload.
- **Admin:** routes with `access: 'admin'` need `workspace.role === 'admin'`, otherwise 403 `forbidden`.
- **Re-authentication:** routes with `reauth: true` also need `authTime` at most 10 minutes old. Otherwise the server answers 403 `reauth_required` with `maxAgeSeconds: 600`. The client signs in again with `max_age=600` and then retries.
- **Existence is not leaked:** a resource id that is not in the session's mailbox (or workspace, for admin routes) answers 404 `not_found`, exactly like an id that never existed.

## 4. Pagination

- **Cursor only.** A request takes `?limit=` (1 to `pageSizeMax`, default `pageSizeDefault`) and `?cursor=`. The response is `{ items, nextCursor }`; mailbox lists add `state`.
- **No totals.** A response never carries page numbers or totals that need a full scan.
- **Cursors are opaque.** A cursor is valid only with the same query parameters. With any other parameters, or when malformed, it answers 400 `invalid_cursor`.
- **Ordering:** threads sort by `lastDate` descending, then `id` descending. Drafts sort by `updatedAt` descending, then `id`. Sends sort by `createdAt` descending, then `id`. Admin lists sort by address or name, ascending.
- **Pages are keyset-based.** A thread that changes while a client pages may appear on two pages or move above the cursor. Clients deduplicate by `id`.

## 5. Idempotency and concurrency

**`Idempotency-Key`:**
- Routes with `idempotency: 'required'` reject a request without the header with 428 `precondition_required`.
- The key is 1 to 64 characters of `[A-Za-z0-9_-]`. The client makes one key per user action (a UUID) and reuses it on every retry of that action.
- **Order of checks:**
  1. Authentication, CSRF, `access`, re-authentication, feature availability (501), rate limits and missing headers (428).
  2. **A committed key replays here**, before any existence or `If-Match` check: a replayed `sendDraft` succeeds although its draft is gone.
  3. A key in progress answers 409 (below).
  4. Existence (404), `If-Match` (412) and validation, then the effect.
  Answers from steps 1, 3 and 4 are never stored.
- **In progress:** before the operation's first await (for example an upload's streaming PUT), the server writes the key with an in-progress marker. A failed operation deletes the marker; a marker left by a crash expires after 5 minutes.
- The server keeps a key for `idempotencyRetentionSeconds` (24 h), scoped to the mailbox (or the workspace, for admin routes), together with a fingerprint of the operation, path parameters and body. The record commits in the same transaction as the operation's effect.
- **Scope exceptions:** `saveAttachmentToDrive` and `importFromDrive` act for the account user (in their Drive, or under their pick), so their keys are scoped to the mailbox **and the account user** (section 8.5). After the mailbox changes owner, the new owner's same key is a new action, never a replay of the previous owner's result.
- **A replay** returns the stored status and body, with `Idempotency-Replayed: true`. A replayed `sendDraft` returns the send's current state (`getSend`), so a stale `pending` and `undoRemainingMs` are never shown after release. A replayed `createLinkUpload` keeps the same upload id and returns its current state (`uploading`, `complete` or `abandoned`).
- **The same key with a different fingerprint** answers 422 `idempotency_key_reused`.
- **A replay while the first request is still running** answers 409 `idempotency_in_progress` with `Retry-After`. This answer also means the operation may already have taken effect (for example a `sendDraft` committed but not yet confirmed durable), so the client retries with the same key until it gets another answer.
- **Only successful (2xx) results are stored.** Any 4xx other than `idempotency_in_progress`, and any 5xx, had no effect, so a retry with the same key runs again; after fixing the request the client may reuse the key or make a new one.
- **One exception, `saveAttachmentToDrive`:** its effect is in Drive, which cannot commit together with Mail's record. A 5xx or a lost response may follow a file Drive already stored, so the server passes Drive a stable operation id, `SHA-256(account user id, mailbox id, key, fingerprint, nonce)`, so a same-key request after the mailbox changes owner never maps to the previous owner's file, and Drive deduplicates it durably for at least `idempotencyRetentionSeconds` and returns the original file for it. The nonce is random, written into the key's record when the record starts and kept for the record's life, so a key used again after its record expired starts a new Drive operation and never returns or recreates an earlier file. A record from before the nonce has none and keeps its earlier operation id. A same-key retry therefore returns the first file and never creates a second one (section 8.5). **A result that may have taken effect pins the key:** a 5xx after the Drive call started keeps the key bound to its fingerprint for `idempotencyRetentionSeconds`, so a different body under that key answers 422 `idempotency_key_reused` instead of creating a second file, and the same body reconciles through the operation id. Because the effect is in the user's own Drive, this route's keys are scoped to the mailbox **and the account user**: after the mailbox changes owner, the new owner's same key is a new action, never a replay of the previous owner's file.

**`If-Match`:**
- Drafts carry a `revision`. `replaceDraft` and `sendDraft` require `If-Match: <revision>`; `deleteDraft` accepts it.
- A missing header where it is required answers 428 `precondition_required`.
- A revision that is not current answers 412 `revision_mismatch`. The client re-reads the draft and resolves the conflict. The server never merges drafts.

**Naturally idempotent writes:**
- `updateThreads`, `updateSettings`, `renameLabel` and `updateMailbox` set values, so repeating them has the same effect.
- `DELETE` answers 204 whether or not the resource still exists in the session's scope.

**`state`:** exactly the routes with `state: true` in `ROUTES` carry the mailbox `state` as a top-level field: `getSession`, `listViews`, `listThreads`, `getThread`, `listLabels`, `listDrafts`, `listSends` and `updateThreads`. Every value read at the same moment is the same, and any change to the mailbox moves it.
- No other response carries a mailbox `state`, and there is no state header. A `Send`'s own `state` field is its send state, not the mailbox state.
- Other writes return the resource they changed (or 204). The client associates a bare resource with a mailbox state by reading one of the routes above, or from the live-update push of the new `state` (section 9).

## 6. Errors

Errors are RFC 9457 `application/problem+json`, in the same shape as the Kofra API:

```json
{ "type": "urn:kofra-mail:problem:revision_mismatch", "title": "Draft changed elsewhere", "status": 412,
  "code": "revision_mismatch", "requestId": "01J…" }
```

- **`type`** is `urn:kofra-mail:problem:<code>` (`PROBLEM_TYPE_PREFIX`), a stable URI that names no host. A deployment that publishes error pages may configure a documentation base instead, giving `<base><code>`.
- **Switch on `code`.** Clients never use `title` or `detail` for logic. `ERROR_STATUS` in `src/errors.ts` fixes the status of every code.
- **Field errors:** `invalid_request` and `invalid_header` carry `errors: [{ field, code }]`, where `field` is a JSON Pointer such as `/to/3/email`.
- **Limits:** `limit` carries the exceeded bound.
- **Retries:** 429, 503 and 409 `idempotency_in_progress` carry `Retry-After` and `retryAfterSeconds`, a non-negative integer number of seconds. 409 `upload_in_use` is not retryable; create a new upload.
- **During a restore:** while a mailbox is being restored, its routes answer 503 `mailbox_restoring`. Deliveries meanwhile wait in the queue.
- **Not yet available:** a feature whose dependency is not live (for example `importFromDrive` before the Drive picker) answers 501 `feature_unavailable`, and `Session.features` reports it as off.
- **No content in errors:** `detail` never contains message content, other mailboxes' addresses or secrets.

The HTTP client and in-memory fake accept an optional `AbortSignal` on `getSettings` and `listIdentities`. A pre-aborted read rejects with the exact `signal.reason` before it starts. In the HTTP client, a response that arrives after cancellation is discarded before it can call `onProblem`. A new read can retry with a fresh signal or no signal.

## 7. Routes

`ROUTES` in `src/routes.ts` is normative: method, path, success status, idempotency, `If-Match`, `state`, access and re-authentication per operation. All paths are under `/api/v1`.

**Not in version 1:**
- groups;
- filters and vacation replies;
- contacts;
- changing the primary domain;
- deleting a mailbox or domain;
- JMAP.

The M2 admin screen's group form stays demo-only until groups are designed.

## 8. Semantics

### 8.1 Folders, views and threads

**Folders and keywords:**
- Each message is in exactly one `folder`: `inbox`, `archive`, `spam` or `trash`.
- `unread`, `starred` and `labelIds` are per message.
- `sent` marks copies written by this mailbox's send path.
- `View` (in `src/wire.ts`) defines when a thread appears in a listing. Summary fields are computed over the thread's qualifying messages.

**`updateThreads`:**
- It applies `set` to every message of each listed thread, and to all threads or none.
- An unknown thread id fails the whole call with 404 `not_found`.
- `ifFolders` is optional and gives, for every listed thread, the `folders` the client last saw. The whole call fails with 412 `revision_mismatch` if a thread has left one of those folders, or has messages in Spam or Trash that the client did not list. Messages added to Inbox or Archive, such as a sent reply, do not count as a move. A call that finds every listed thread already entirely in `set.folder` passes, so repeating it still succeeds.
- An unknown label id fails with 400 `invalid_request`.
- Moving messages into `spam` or out of it also trains the mailbox's spam filter ("Report spam" and "Not spam").

**Expiry:**
- A message expires `spamTrashRetentionDays` (30) days after it entered Spam or Trash.
- Moving it out of Spam or Trash cancels the expiry.
- When it expires, the mailbox removes it from the index. Bytes are erased only when storage garbage collection is enabled, so the UI makes no erasure claim.

**Threading:**
- Gmail's rule: the same normalised subject, linked by `In-Reply-To` or `References`, or by our `inReplyTo` on a sent reply.
- A new thread starts after `threadMessages` (100) messages, so `getThread` never pages.

**Message text:**
- `text` holds at most `messageTextBytes` of plain text, with `textTruncated` set when there is more.
- The full message is always available through `getBodyUrl`, for every message. The content origin renders plain-text-only messages as escaped text.

### 8.2 Search

**Where it applies:** `q` filters within `view`. To search all mail, the client sends `view: 'all'`.

**Terms:**
- Terms are separated by spaces; double quotes group a phrase.
- All terms must match the same message.
- A term without an operator matches subject, addresses, the first `searchBodyBytes` of body text and attachment names.
- Such a term matches whole words. In Chinese, Japanese, Korean, Thai, Lao, Khmer and Burmese it also matches inside longer text, because words there are not separated by spaces.

**Operators:**

| Operator | Matches |
|---|---|
| `from:` | sender name or address |
| `to:` | To or Cc name or address |
| `subject:` | subject |
| `label:` | label name (exact, case-insensitive) |
| `has:attachment` | messages with attachments |
| `is:unread`, `is:starred` | the keyword |
| `before:YYYY-MM-DD`, `after:YYYY-MM-DD` | date, at midnight in the time zone given by the `tz` parameter (IANA name); UTC without it |
| `larger:N[k\|m]` | size in bytes |

- An unknown operator is treated as literal text.
- An invalid or empty date or size (`before:`, `larger:`, `larger:huge`) matches nothing; it is not an error and not literal text.
- Matching is case-insensitive, after Unicode NFKC normalisation.

### 8.3 Drafts, send and undo

**Saving a draft:**
- `from` must be one of the user's identities, including the pending primary, otherwise 422 `invalid_sender`.
- `getSettings` falls back to the pending primary for `defaultFrom` when there are no active identities; an explicit `updateSettings` of `defaultFrom` still requires an active identity.
- Recipient and attachment counts may not exceed the send limits.
- Address syntax is not checked, because drafts may be incomplete, but lengths are: an address over `addressBytes` (254), a link URL over `linkUrlBytes` or a link name over `linkNameBytes` answers 400 `invalid_request` (`too_long`).
- **Header text:** a subject, display name or address (and, on admin routes, a mailbox `displayName`, which is the From name of its identities) that contains a control character other than tab (CR and LF included) answers 422 `invalid_header`, with the field in `errors`. It is never stripped. `hasHeaderControl` in `src/headers.ts` is the rule. Link names and URLs with control characters answer 400 `invalid_request`; file names are checked when uploaded (section 8.4).
- `inReplyTo` and `forwardOf` must name messages in this mailbox when first set. When `inReplyTo` is first set, the server copies the parent's `Message-ID` and `References` into the draft, bounded: only ids that pass `isSafeMessageId`, the first and the last 10 (an unsafe parent id is never stored, and the reply then has no `In-Reply-To`), so the reply keeps its threading headers even if the parent later expires. A later `replaceDraft` that carries the same value over stays valid even after the source message expired or was deleted, like an attachment already on the draft.

**Attachment references:**
- `upload`: an unexpired upload of this mailbox.
- `message`: an attachment part of a message in this mailbox (forwarding). Its name is the one the index stored: names from third-party mail and Drive have control characters, `/` and `\` removed and are cut to 255 UTF-8 bytes when indexed (`indexedAttachmentName`), a received name before its extension (`shortenedAttachmentName`), and the outbound MIME encodes every name that is not a plain token (RFC 2231). The draft holds a reference on that part, so Trash expiry of the source message cannot remove it before the draft is sent or deleted.
- `link`: a credential-free `https:` URL; it is sent as a link in the body and does not count toward `attachmentsPerMessage`.
- `file_link`: a completed link upload of this mailbox, sent as a revocable download link (section 8.8). It does not count toward `attachmentsPerMessage`; a draft has at most `fileLinksPerMessage` of them. A draft whose encoded size exceeds `outboundMessageBytes` is refused at send with `message_too_large`; the client then offers to send large files as file links (when `features.fileLinks` is on), to remove them or, when `features.drive` is on, to share them as a Drive link (workspace members only).
- An upload referred to by a draft does not expire.

**`sendDraft` checks** (each a 422 code, except the subject length, 400 `invalid_request`):
- 1 to `recipientsPerMessage` recipients, all syntactically valid (`invalid_recipients`, `too_many_recipients`);
- A local part containing `=?` is refused because RFC 2047 encoded words are not allowed inside an addr-spec.
- `from` is an identity with `sendAs: 'active'` (`invalid_sender`);
- file attachments ≤ `attachmentsPerMessage` (`too_many_attachments`);
- encoded size ≤ `outboundMessageBytes` (`message_too_large`, with `limit`);
- header text, again (`invalid_header`), and the subject fits `subjectBytes` (`invalid_request`).

**Threading headers are trimmed, never refused** (`threadingHeaders` and `isSafeMessageId` in `src/headers.ts`). An unsafe parent `Message-ID` leaves out `In-Reply-To`. The provider request sets no header of its own except `In-Reply-To` and `References`, and the frozen `Reply-To` goes in its structured `replyTo` field.

**If the checks pass:**
- The draft becomes a `pending` send and leaves the draft list.
- The response is 202 with `undoUntil` (now plus `undoSeconds`) and `undoRemainingMs`.

**`undoSend`:**
- It succeeds while the send is still `pending`. It returns the draft under its original id, with a new revision, and the send becomes `cancelled`.
- The server releases a send no earlier than `undoUntil`. After release, undo answers 409 `send_not_pending`.
- A retried undo with the same key returns the same draft.

**At release** the server checks again that the mailbox has the owner who sent it and that `from` is still an active identity. If either changed during the undo window, the send ends `failed`, each recipient `failed` with reason `invalid_sender`; nothing is sent and no sent copy is written.

**After release:**
- The sent copy appears in this mailbox (`sent: true`, folder `archive`, or `inbox` when sent to oneself) with `send.state`. Bcc recipients are kept only in the sender's index, never in any stored or delivered MIME.
- `getSend` reports per-recipient status: `pending`, `sent`, `failed` or `suppressed`.
- `delayed` means the shared daily sending quota is reached. `delayedUntil` gives the next attempt, and the message is not lost.

### 8.4 Uploads and attachments

**`createUpload`:**
- The body is the file, at most `uploadBytes` (25 MiB). A larger file answers 413 `payload_too_large`.
- `name` is a query parameter, 1 to 255 UTF-8 bytes, with no `/`, `\` or control characters.
- The server streams the bytes to object storage, computes `sha256` and returns the `Upload`.
- An upload no draft refers to is released after `uploadRetentionSeconds` (24 h).

**Downloads:** `getAttachmentUrl` returns a content-origin URL valid for `contentUrlSeconds` (5 minutes). It always downloads as `application/octet-stream` with `Content-Disposition: attachment`, and is never rendered by the app.

**The client's size check:** `attachmentBudget(limits, body)` is an estimate. The server's encoded-size check decides, and the client offers file links or a Drive link for files it refuses.

### 8.5 Drive

`features.drive` is on when the Mail Worker has the `DRIVE` binding to Drive's `MailSave` entrypoint and the session names the user's core account (`accountId`, which Drive keys files on). Otherwise `saveAttachmentToDrive` answers 501 `feature_unavailable`. The staff inbox never has it. A web app from before derived save keys cannot replay a save whose reply was lost after a reload, so a rollback to one removes the `DRIVE` binding before Mail is reverted and adds it back only after the forward release ([order](../../docs/operations/02_production_deploy.md#rolling-back)): the button goes away, and a save younger than `idempotencyRetentionSeconds` replays once Drive is back. `importFromDrive` answers 501 `feature_unavailable` until the Drive picker and I1's per-action token exchange exist.

**`importFromDrive`:**
- Flow: the app opens the Drive picker → the picker returns `pickId` by `postMessage`, and the app checks the message origin → the app calls this route.
- The server exchanges the session for a token with audience Drive, the `drive.read` scope, the picked file ids and a lifetime of at most 5 minutes.
- A `pickId` is bound to the account user who chose the files as well as the mailbox, and so are this route's idempotency keys. After the mailbox changes owner the pick answers `not_found` to the new owner, with a fresh key or the previous owner's committed key; the chooser's own replay still returns its result after the pick expired.
- `copy` returns uploads. `link` returns link attachments for workspace members.

**`saveAttachmentToDrive`:** saves the attachment into the user's own Drive, at the top of their library.
- Mail reads the attachment with this same operation over the mailbox's `mailApi` RPC, behind the gates every operation has. The bytes stay in the Mail Worker for the Drive call; the response carries only the Drive file's id and name.
- Mail calls `MailSave.save(accountId, operationId, name, bytes)` over the private service binding. Drive trusts the account id because only Mail can bind it, adds the file only for an account a Drive session would admit, and never lists or reads the user's other files.
- Drive derives the file's id from the account and the operation id of section 5 with a key only Drive holds, so a repeat of the same operation id returns the original file instead of a new one, and `MailSave.find` returns only a file Mail saved for that account.
- If the name is taken, Drive saves the file as `name (2).ext`, then `(3)` and so on, within its name limit. It never replaces or renames an existing item.
- A final Drive refusal (too large, over quota, no free name, not admitted) answers its 4xx without `Retry-After`, and frees a key that no earlier request used. A 404 for a save the member discarded in Drive keeps the key bound, because that operation stays gone: a retry answers 404 again and never starts a new one. Only a Drive outage answers 503 with `Retry-After`.
- A replay asks Drive for the file again, so it answers 403 once the account loses Drive and 404 once the file is gone, instead of repeating the stored result.
- The key's record lives in `directory_api_keys`, under a key derived from the account user, the mailbox and the `Idempotency-Key`. It holds the request's fingerprint, the operation's nonce and either the in-progress marker or `done`, never the Drive file id or name: a replay gets those from Drive. A record written while Mail still stored the file reads as `done`. The record of a save with a key in the web app's format for that attachment also holds that `Idempotency-Key` and a value derived from the account user, the mailbox and the attachment, so Mail can find the account's latest such save among the records. Mail keeps nothing else about a save: a save whose key is freed leaves nothing behind, and every record ends `idempotencyRetentionSeconds` after its save started.
- The web app's key for a save is 48 hex digits of SHA-256 over the message and the part, then `-` and the save's number. A page that saw no answer for the attachment sends number 0. After an answer it sends one more than the save that answered, and after the last number, 999999999999999, it goes on from 1, so it never sends a key Mail refuses. Every page, tab and browser therefore sends the same key for the same save, and a retry after a lost reply replays it. That holds after a reload, in another tab and when the browser refused or cleared its storage, and the web app keeps nothing in the browser. Once a page sees a save answered with a 2xx or a final 4xx, its next click on that attachment sends the next key, a new save: after a 404 for a file deleted or discarded in Drive, the next click saves again. A 401, 403, 409, 429, 5xx (including 501 when Drive is not connected) or no answer keeps the key. Mail answers number 0 as the account's save of the attachment in this format that started last and whose record lasts, passing over a save that never finished, is no longer in progress and holds no file in Drive, such as one Drive refused when Mail could not free its key. That save stored nothing, so an earlier save answers when one is left, and otherwise number 0 continues that save. Mail names that save's key in the response's `Idempotency-Key`, on a success or a problem such as a 404. The page says the file is already in Drive, and its next click follows that key. So a reload after a lost reply gets that file back. The click after it is a new save, unless another save already holds the next number: that click then replays that save, says it is already in Drive and adds no file, and the page goes on from it. Once the latest save's record has expired, number 0 starts a new save. Mail answers every other key with its own save while it keeps that save's record, `idempotencyRetentionSeconds` from the save. A key a client chose, or one in this format for another attachment, is a new save, and a web app key is never answered with its file. A client that sends this format for this attachment takes part in the web app's saves: Mail cannot tell its save from a page's whose reply was lost, so a reload may get the client's file first, and a later click may replay a number the client used, so the page never promises a copy. Clicks in two tabs that each saw no answer are one save. A save keeps its keys, its answer and its replay flag to the account and mailbox that started it: after a switch, the page sends nothing for an earlier save and shows nothing from it.
- **Deletion:** Mail's scheduled run, each minute while `MAIL_BACKEND_ENABLED` is on, deletes up to 100 of these records whose `idempotencyRetentionSeconds` have passed, oldest first. A record is therefore gone about a minute after its 24 hours; a burst of more than 100 a minute drains at 100 a minute. The run touches no other record in the table. Mail has no account, mailbox or workspace closure yet, so a closed owner's records also end this way.
- Mail writes its in-progress marker, **with the request's fingerprint**, before the Drive call. For this route the marker never simply expires: if no result is stored, it becomes the pin above when its 5 minutes run out, so a crash after Drive stored the file still binds the key to that fingerprint for `idempotencyRetentionSeconds`. A 5xx or lost reply that the server saw ends the 5 minutes at once. A retry after a crash, a 5xx or a lost reply first asks Drive for the operation id's file (`MailSave.find`), before reading the attachment again, so it succeeds even if the source message expired in between; only an unknown operation id reads the attachment and uploads it. Mail then marks the key `done`.

### 8.6 Admin

**Domains:**
- `addDomain` registers a `secondary` or `alias` domain as `pending`. Routing and sending turn `active` only after their onboarding. The domain must be a DNS zone the operator controls, which is checked outside this API. Domain names are unique across workspaces; the operator confirms ownership before routing turns on and can release a `pending` domain that another workspace added without owning it.
- A duplicate domain answers 409 `domain_exists`.

**Mailboxes:**
- `createMailbox` needs `ownerUserId` from `listMembers`, an invited or active member without a mailbox.
- The primary address must be on a primary or secondary domain of the workspace (otherwise 422 `domain_not_in_workspace`) and not already used (409 `address_taken`).
- A mailbox is never bound to an account by matching email.
- A new mailbox cannot send, internally or externally, until the allow-list job deploys at least one of its identities and marks that identity `active`.

**Aliases:**
- `createAlias` adds an address on a primary or secondary domain. An address on an alias domain is implicit: `x@alias.example` reaches `x@primary.example`.
- A mailbox or alias address whose local part contains `=?` is refused with `invalid_request` (RFC 2047 encoded words are not allowed in an addr-spec, and sending refuses them).
- At most `aliasesPerMailbox` per mailbox, otherwise 422 `limit_reached`.
- With `sendAs: true`, the alias shows as `pending` in the owner's identities until the sending allow-list is redeployed through CI.
- `deleteAlias` stops delivery to that address at once.

### 8.7 Link storage

File links (outbound plan, M3-13 and M3-15) keep their files in an S3-compatible bucket. There is no built-in provider: the deployment configures one, and a workspace admin can add the workspace's own bucket instead.

- **Locations.** `createLinkLocation` takes `{ endpoint, region, bucket, prefix, pathStyle, read, write }`. `read` is a read-only key, used only to serve downloads; `write` is a read-write key, used for uploads and cleanup. The new location becomes the workspace's `current` one: new links use it. Older locations keep serving the links made with them. A workspace has at most 8 locations (otherwise 422 `limit_reached`). Without a current location, new links use the deployment's storage, if `listLinkLocations` reports `deployment: true`.
- **Fields never change.** A location's endpoint, region, bucket, prefix and path style are fixed. Moving to another bucket is a new location.
- **Secrets are write-only.** No route returns a secret or a full access key id; a location reports only each key id's last 4 characters. Secrets are stored encrypted and are never logged.
- **Credentials rotate in place.** `rotateLinkLocationCredentials` replaces both keys of a location after the new keys pass the save check. The location keeps its id, so its links keep working.
- **The save check** runs on create and on rotation, before anything is stored ([link storage](../../packages/link-storage/README.md)). A failure answers 422 `storage_check_failed` with one fixed `reason` from `STORAGE_CHECK_REASONS` and nothing from the provider. The check sees only its own probe key on the S3 endpoint, so the admin must keep every key of the location private. It cannot detect a public Cloudflare R2 bucket, because R2 publishes buckets only through r2.dev or a custom domain.
- **Deleting** a location that does not exist answers 204 (section 5). For an existing one:
  - 409 `location_in_use` while any live link, pending delete, draft attachment or unfinished upload uses it, and 204 once nothing does;
  - 501 `feature_unavailable` while the deployment cannot tell what uses a location (no usage check is bound): the location is never deleted on a guess;
  - 503 `unavailable` with `Retry-After` while another delete of it is still checking its usage; retry to learn the outcome.
- **While a delete checks,** the location is listed with `state: 'deleting'`. Its links keep working, and new links wait with 503 instead of using another location. If the delete is refused or does not finish, the location is `active` again within a minute.
- **Not configured:** a deployment without the credential encryption key answers 501 `feature_unavailable` to create and rotate.

### 8.8 File links

A file too large to attach can be sent as a link (outbound plan, M3-13 and M3-15). Each recipient gets `https://<link host>/f/<token>`: a download page on a host separate from the mail app and the content origin, with the file kept in the workspace's link storage (section 8.7).

- **Uploads.** `createLinkUpload` (`{ name, size }`, Idem) starts an upload of at most `linkFileBytes`; the client sends each part with `putLinkPart` (every part `linkPartBytes`, the last the remainder) and then `completeLinkUpload`. `getLinkUpload` reports the upload for a resumed client, and `deleteLinkUpload` abandons it. A replay of the create still returns the original id with state `abandoned`, while `getLinkUpload` answers `not_found` for that upload. Only a `complete` upload can be attached. While `Session.features.fileLinks` is off, these routes answer 501 `feature_unavailable`.
- **Attaching.** A draft refers to a completed upload with `{ kind: 'file_link', linkUploadId, expiry }`. `expiry` is a number of days (7, 30 or 90 are offered; any whole number from 1 to `linkExpiryMaxDays` is accepted) or `'never'`, and defaults to `linkExpiryDefaultDays`. Any other expiry, or more than `fileLinksPerMessage` file links, answers 400 `invalid_request`; an upload that is not this mailbox's, or not complete, answers 404 `not_found`. A `file_link` already on the draft keeps its upload when the draft is saved again; only its expiry may change. The first attachment claims the upload for that draft, its revisions, and its send. Another draft answers 409 `upload_in_use` for a claimed upload. Removing the attachment or deleting an unsent draft releases the claim; undo keeps it on the restored draft. Once the send is released, the claim never moves.
- **At send.** `sendDraft` fixes each link: a random 128-bit token on the deployment's link host, the file's name and size, and `expiresAt`, the message's `Date` plus the chosen days (UTC), so the date printed in the message and the link's real expiry agree. A deployment without a link host answers 501 `feature_unavailable` to a draft with file links. Below the body the message lists one line per link: its name, size, URL and `until <date> UTC` or `no expiry date`.
- **When a link works.** From the release of the message (never during its undo window, and never after an undo) until the sender revokes or deletes it, or until `expiresAt`. Every link must have at least an hour left when the message is handed to the provider, and when it is handed to a recipient in the same workspace; otherwise those recipients end `failed` with reason `link_expired` and nothing is sent to them. A message already handed on keeps its links as they are.
- **Managing links.** `listLinks` pages the mailbox's links, newest first, each `pending` (not released yet), `live`, `expired` or `revoked`. `revokeLink` stops a link at once (a download already streaming may finish) and answers once the revocation is durable; until then it answers 503 `unavailable` with `Retry-After`, and the client retries. `deleteLink` revokes the link and removes it from the list; like every DELETE it answers 204 for an unknown link.
- **The download page** shows the file's name and size, the sender, until when it is available, a Download button and "Report abuse". It runs no script and shows every name as text. Every request, after a per-IP flood limit, checks that the link is live; an unknown, revoked or expired link answers the same 404, so a token reveals nothing. Each link serves at most 100 times its size per hour and 1,000 times its size in total (a Range request counts only the bytes it asks for) and answers 429 past either. Downloads are always `application/octet-stream` attachments; files are neither previewed nor scanned for viruses. Reports reach the operator, who can revoke a link.

## 9. Live updates

- `GET /api/v1/events` upgrades to a WebSocket on the same session.
- The server sends `{"type":"state","state":"<new state>"}` after any change to the mailbox. The client refetches what it shows.
- The upgrade checks `Origin` against the app origin, like every non-GET request, because `SameSite=Lax` cookies are also sent from sibling same-site hosts.
- The socket carries no message data. It is closed when the session ends or the mailbox changes owner, and the client reconnects with backoff.

## 10. Limits

`LIMITS` in `src/limits.ts` is normative, and `GET /session` serves the values in force. Where a bound comes from outside the contract:

- Inbound size, recipients, file attachments and header values follow Cloudflare Email Service. Uploads match the inbound size.
- The outbound size stays at 5 MiB until the sent-copy serializer and the mail parser fit the memory budget at a higher limit and a large non-ASCII body has been measured at the provider. 24 MiB was accepted for an attachment-heavy message.
- The subject bound is the RFC 5322 line length, and the address bound is the RFC 5321 path length.
- Aliases per mailbox match Google Workspace, so imported directories fit.
- Labels per message is the mailbox journal's bound.

## 11. Conformance

`defineConformance(name, makeHarness)` in `src/conformance.ts` registers the suite with `node:test`. An implementation passes when every case passes. The fake runs it in `packages/mail-core`, and the backend runs it over HTTP in local workerd, with and without the send path (`workers/mail-backend/test/mail-http.test.ts`, `mail-send-conformance.test.ts`). The suite checks `MailService`, which has no headers, so the HTTP client's own tests check the wire. Case titles are numbered, and other tests cite those numbers.
