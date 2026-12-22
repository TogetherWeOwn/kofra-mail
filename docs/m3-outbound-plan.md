# M3 outbound: send path design

The send half of the [Mail API contract](../contracts/mail-api/README.md) (`sendDraft`, `undoSend`, `getSend`, `listSends`, drafts and uploads) on Cloudflare Email Sending. Every package in section 3 has merged except the end-to-end matrix (M3-12) and group From rewriting (M3-10, gated on groups). Sending stays off until the gates in section 4 pass.

This page keeps the decisions and constraints that span the mailbox Durable Object, the journal, the sweeper, the directory and `mail-send`. The code carries the step-by-step mechanics.

## 1. Global rules

- **Off by default.** The send path runs only with `MAIL_SEND_ENABLED=on`.
- **No live sends** except to the approved test route's addresses, and no sender promotion, new spend or DNS writes, until launch approval.
- **The mailbox Durable Object owns all send state.** The `send` queue carries ids only, in two message kinds. A **dispatch** message may lead to one `send()` call. A **result notice** only says that a stored provider result is waiting (section 2.4, consumer step 6), and it never leads to a `send()` call.
- **Directory checks are one statement.** Every check of a send's sender (at `sendDraft`, at release, at each claim, at `authorizeDispatch` and in the internal handoff) is one indexed, primary-consistent directory statement. It requires the workspace, the mailbox, the submitting user as owner and `from` as an active identity of that mailbox, together. Two separate reads could combine states that were never true at the same time.
- **No content in logs or alerts.** No message content, subjects or addresses. An address appears only as a count or as the first 8 characters of its SHA-256.
- **Send state is journalled and published before it matters.** The journal publishes drafts and settings within 60 seconds and flags within an hour, but the shortest undo window is 5 seconds. So the send path waits for a **publish barrier** (section 2.1).
- **Restores are fenced and resume sending through timers** (section 2.5). "Restoring" or "not ready" never spends an attempt and never ends a send in `failed`.
- **The inbound design is fixed.** If a change needs different storage keys, holder ordering, journal recovery boundary or recovery epoch, write a design note first. Do not adapt them locally.

## 2. Send state machine

```
sendDraft ──► pending ──(undo)──► cancelled
                │ alarm at undoUntil
                ▼
            releasing ──► queued ──► sending ──► sent | partial | failed
                              ▲          │
                              └─ delayed ◄┘  (daily quota reached: timer until reset)
```

`releasing` and `queued` are internal. The contract reports both as `sending`.

### 2.1 Publish barrier

A publish writes the journal delta up to the current `seq`, then the manifest that covers it, conditional on the previous manifest's ETag. One publish runs per mailbox at a time. A barrier that arrives during a publish joins it or publishes the remainder after it, so two barriers never race the manifest ETag.

These steps wait for a publish that covers their own commit:

| Step | Why |
|---|---|
| `sendDraft` answers 202 | A restore cannot bring back the draft and lose an accepted send. The undo window absorbs the latency. |
| `undoSend` answers 2xx | A restore cannot bring back a `pending` send the user undid, which would then go out. |
| Release, before enqueue (step 4a) | A restore cannot bring back a draft whose message went out, or drop its sent copy. |
| Mark, before `send()` | A restore after `send()` always finds the recipients `attempting` under the lease that bounds the call, so the next claim waits out that lease and counts them as ambiguous. |
| Any terminal transition is reported or acted on | A restore cannot rewind a finished send and send it again, or revive a send the user saw fail. |
| The send's object holders are released | A restored, unfinished send never points at deleted objects. |

- A same-key replay of `sendDraft` or `undoSend` also waits until the original commit is published, so a lost response never hands out an unpublished result.
- If the publish fails after `sendDraft` or `undoSend` committed, the request answers 409 `idempotency_in_progress` with `Retry-After`, never a 5xx. The action took effect, and the client retries with the same key.
- Inside the alarm or the consumer, a failed publish stops the step and leaves its timer.
- The idempotency rows of `sendDraft` and `undoSend` are journalled in the same event as their effect, so a retry after a restore returns the original result.

### 2.2 One drive timer per send

Each send has exactly one timer row, `send_drive`, from `sendDraft` until its cleanup finishes. Every step moves that row; none inserts a second one. Only the end of cleanup deletes it. While an internal recipient waits for its handoff, every move takes the earlier of the step's own time and the handoff's next retry, so a quota wait or an external backoff never postpones an internal delivery.

The handler re-arms its own row with backoff before it acts. Each run takes a fresh driver token, and every later commit of that run requires the token and the state it started from. A run that outlived its budget or was overtaken may finish its remote I/O, because an object PUT cannot be cancelled, but it commits nothing. So a lost, duplicated or dead-lettered queue message, a crash in any step, or a failed publish is always re-driven, and two drivers never act for one send.

### 2.3 Writes from the API

The check order is contract section 5. A committed idempotency key replays before the draft's existence or revision is checked, so the retry of a `sendDraft` whose response was lost returns the send even though the draft is gone.

`sendDraft` commits in one transaction and then waits for the barrier:

1. Validate the draft (contract section 8.3).
2. Insert the send as `pending`, with `dateAt = undoUntil`, which becomes the message's `Date` and never moves. The send points at the immutable draft revision and its holders and records the submitting user. It also **freezes every other input of the MIME bytes**: the identity's display name, the `Reply-To` from settings, the MIME builder's version and, for a reply to a sent copy, the request's `In-Reply-To` and `References`. The boundary, our `Message-ID`, the sent copy's message id and its holder id all derive from `sendId`. So the bytes, and their digest, depend only on the send row.
3. Delete the draft row. Steps 2 and 3 are one journal event, so a restore replays both or neither.
4. Create the `send_drive` row at `undoUntil`.
5. Store the idempotency result.

`undoSend` runs only from `pending`. In one journal event it sets `cancelled`, restores the draft under its old id with a new revision, and stores the idempotency result. If the sweeper answered `lost` for one of the send's sources (section 2.7), the draft cannot be restored, so `undoSend` answers `send_not_pending` and release fails the send with `delivery_error`.

### 2.4 Release, the consumer and finishing

**Release** runs in the drive handler:

1. **Commit `pending` to `releasing`** only once a publish covers the `sendDraft` event. Because every input is frozen (section 2.3, step 2), a rerun after a restore rewound this commit, a settings change or a builder deploy still builds identical bytes and the same content-addressed key. The provider generates its own `Message-ID` and `Date`.
2. **Re-check the owner, send-as and limits, and classify recipients.** The owner or an alias may change during the undo window. A failure ends the send `failed` (`invalid_sender`, `message_too_large`, or `delivery_error` for a source the sweeper confirmed `lost`, which also alerts) and writes one failed ledger row per recipient, so `getSend` reports each one. A transient read error retries instead. A directory point lookup marks a recipient **internal** when its address routes to a mailbox of this workspace. Release records only that classification. The handoff resolves the destination at delivery time.
3. **Store the sent copy.** Build the MIME, make one sweeper call, `registerSend`, then PUT the object. `registerSend` is one sweeper transaction that picks the generation, adds the sent copy's index holder and the send's raw holder, and persists a **registration** keyed by (workspace, mailbox, `sendId`) with the exact generation key. The registration lives in the sweeper, outside the mailbox journal, so a restore cannot rewind it, and cleanup finds the holders through it. A repeat with the same digest returns the same record. A repeat with a different digest, or one that arrives after `releaseSend` tombstoned the send, is an invariant breach: stop, alert, no PUT. Every PUT has a timeout of at most 10 minutes and starts only right after the run's own successful `registerSend`, while its driver token is current. So every object a PUT writes sits under a ledger row, which the sweeper retires only after the 35-day grace. The sweeper also deletes a retired generation twice, 24 hours apart, so an object that a late write recreated in between is removed. The stored MIME never contains a `Bcc` header.
4. **Commit** the sent copy's index row and one `pending` ledger row per recipient, then set `queued`.
   - 4a. **Barrier.** Publish up to this commit. If the publish fails, stop. The drive row resumes here.
   - 4b. **File-link routing** (M3-13). Insert each link's routing row with `INSERT OR IGNORE`, after the barrier and before the handoff and the enqueue.
5. **Enqueue** a dispatch message only if an external recipient is not terminal.
6. **Internal handoff** (M3-8), only after step 4a. It runs in the drive handler, never in the consumer, and needs no quota and no `send()`.
   1. Hold the raw object for the handoff key `internal:<ws>:<mb>:<sendId>` in the workspace sweeper.
   2. Decide and write in **one D1 statement** that inserts the handoff row as `accepted` when the section 1 directory statement holds, or `rejected` with `invalid_sender` or `link_expired`. The first row written is the decision. A later or overtaken insert for the same key is ignored, so a write still in flight can never deliver a send whose failure was published.
   3. Commit the internal ledger rows as `sent`, meaning handed to our inbound pipeline.

   **Expansion at delivery time.** The delivery pipeline resolves the handoff's addresses among the sending workspace's mailboxes only, with the same rules as inbound mail. The resolution and its write are one statement, so the stored **plan** is the routing decision point: a change that commits before it is seen, and the first plan written wins. Children are ordinary single-mailbox `deliveries` rows with `source = 'internal'` and deterministic ids, each holder taken before its row. From then on each child follows the inbound rules, including replay after a recipient's restore. An address that resolves nowhere gets the sender a non-delivery notice. A recipient address of the sender's own mailbox becomes a `file_sent` child that files the existing sent copy into Inbox only if its `folder_rev` still equals the release-time value, so a copy the user moved stays put.

   **Stop rule.** If the directory and the handoff table are not in one database, or the decision or the plan cannot be computed inside its own write, stop and write a design note. Never fall back to a separate check.

Every release step is idempotent, so a crash can cause a second queue message but never zero, and never a second internal delivery.

**Consumer** (`mail-send`):

1. **Claim** (`claimSend`). Refuse a terminal or `cancelled` send, or one with nothing claimable, without a lease. Answer "not now" while the mailbox is restoring, another live lease holds the send, the release is unpublished, the send is `delayed`, or a recipient is `attempting` under a lease that has not expired at `lease_until + clockSkew`, whatever its epoch. The consumer acknowledges without throwing, so waiting never spends a queue retry. Only external recipients are claimed. Every claim repeats the section 1 directory statement, because a `delayed` send can wait hours. Otherwise the claim takes a 5-minute lease with **fence = (recovery epoch, attempt)**. An expired `attempting` recipient is **ambiguous** only if its fence is from an older epoch or was authorized; otherwise `send()` cannot have run and the recipient returns as `pending`. After 5 unfinished attempts in a row the send is **held**, never failed, and an operator resumes or ends it.
2. **Reserve quota** in the account's quota object (M3-6), keyed by (workspace, mailbox, `sendId`, recipient, quota day, fence). A reservation expires on its own unless confirmed, so a stale reservation frees itself. Only the current fence releases a charge. A **never-authorized** fence's charge goes on the send's durable **release list** and is released by the next reservation call or by finish step 3. A **kept** charge (an authorized fence, or an older epoch) stays, like an ambiguous result's, and never blocks a retry. Releasing a fence invalidates it across days, so a stalled consumer cannot re-reserve or confirm under it.
3. **Mark.** In one commit, check that the fence is current, the lease live and the claimed recipients unchanged; set them `attempting`, record the fence in the attempt history, and set a fresh 5-minute `lease_until`. Then wait for the barrier, so the published state holds `attempting` with this `lease_until`. No later step extends the lease, so the published `lease_until` bounds every dispatch under the fence.
   - 3a. **Confirm quota** and build the full `send()` request. These are the last remote waits before authorization.
4. **Authorize** (`authorizeDispatch`). Run the section 1 statement, then in one synchronous step check the epoch and attempt, that no authorization exists under this fence, the lease, the state and every recipient. Refuse when less than `10 s + clockSkew` of the lease remains. Answer `quota_window` near the end of the quota day, so the next attempt is charged to the new day. On success record the authorization and answer with a 10-second dispatch window.
5. **Send.** Call `env.EMAIL.send(...)` with no await after the answer, and only before the window ends. Otherwise abandon the claim.
   - `clockSkew` (30 s, `CLOCK_SKEW_MS`) bounds the difference between the authorizing and the reclaiming clocks. The window ends `clockSkew` before `lease_until`, and a reclaim waits until `lease_until + clockSkew`, so with clocks within `clockSkew` a stale consumer never starts a call after a newer attempt was authorized. Workers has no monotonic clock, so a backward step of the consumer's clock spends part of that budget. M3-0 measured a p99 skew of 4.5 ms with no backward step.
   - What fencing cannot guarantee: the provider has no fencing token and no idempotency key. A call that started in time can still deliver after a newer call, and a timed-out call can still deliver. Each case is an ambiguous event (section 2.6).
   - The structured call has no separate envelope list. A retry to a subset therefore shows only the retried recipients in the provider copy. This is a recorded limitation.
6. **Record** (`recordResult`). With the current fence, record the result class, end the lease and move `send_drive`. With a stale fence, record only confirmed provider facts (`sent`, `suppressed`). A **late confirmation** upgrades a recipient that had already ended `failed`: the best confirmed fact across fences wins (`sent` over `suppressed` over failure), and it never reopens sending. If `recordResult` cannot complete, the consumer stores the result in the D1 table `send_results` (ids, indexes and provider ids only) and sends a result notice. The stored row, not the notice, carries the fact. The drive handler and the one-minute reconciler record it later, even after the send's cleanup.
   - Result classes come from the M3-0 receipt. "Try later" and "our own outage" (account, sender or domain not ready) return recipients to `pending` with backoff and never fail a send. An **ambiguous** result (timeout, reset, unknown 5xx, an unknown code) counts toward a cap of 3 per send, with at least 30 minutes between attempts.
7. **Finish** when every recipient, internal ones included, is terminal.

**The finish rule** applies to every terminal transition. The caps and the deadline apply only to external recipients. An internal row becomes terminal only through its handoff, except for the release-time failures of release step 2.

1. Commit the terminal state with `finish_pending`, end any lease, and move `send_drive` to now.
2. Publish before reporting the state or acting on it.
3. Release the send's holders, through the registration when no sent-copy index row was committed, and release every fence on the release list and every reservation of a recipient that ended without an accepted or ambiguous `send()`. A committed sent copy keeps its index holder until its index row is gone. Each child delivery keeps the raw object through its own holder.
4. Clear `finish_pending` and the release list, and delete `send_drive`.

**Deadline.** At 72 hours of provider-caused waiting, the remaining external recipients end `failed` with `delivery_error`. Quota waits never count. Our own stalls alert instead of failing: no `send()` within 24 hours of release, or 5 lease expiries before Mark in a row.

**Dead-letter queue.** A dead-lettered `send` message only posts a redacted alert and never changes the send, because the drive row re-drives it. `failed` comes only from recorded failures, the ambiguous cap, the deadline, a failed sender check, a source confirmed `lost`, or an operator ending a held send.

### 2.5 Restores

- **Fencing.** A restore raises the recovery epoch first, so every older lease and fence is stale. An authorization from before the restore stays bounded by the published `lease_until`, which the restored state keeps.
- **Epilogue.** The transaction that sets the mailbox `ready` upserts the `send_drive` row of every unfinished send. A `pending` send gets a fresh undo window (`undoUntil` moves, `dateAt` never does), because an undo whose publish failed may have been lost. Every other send is re-driven at once, or at `delayedUntil`. The epilogue never enqueues directly, so a crash during it still re-drives every send.
- **Send path switched off.** While `MAIL_SEND_ENABLED` is off, the handler holds a due `pending` send, and the first firing after it turns on gives that send a fresh window.
- **Attempting recipients** stay `attempting` with their published `lease_until`, and the next claim treats them as ambiguous after `lease_until + clockSkew`.
- **Reset.** A restore clears every send table and every timer row except `journal_flush`.

### 2.6 Duplicate policy

`send()` has no idempotency key. This is a deliberate change from the earlier rule that a retry sends only to recipients still `pending`.

- **A recipient receives a message at least once.** A lost message is the worse failure for personal mail.
- **At most one extra copy per ambiguous event, and at most 3 ambiguous provider errors per send.** Only provider-reported ambiguous errors count toward the cap. An ambiguous event from our side (a restore, or a crash after an authorization) raises the metric and an operator alert, never fails a send, and the crash-loop hold bounds how many one send can have. A crash after Mark and before an authorization is not ambiguous, because the Durable Object records every authorization. After a restore that record may be lost, so every restored `attempting` recipient counts as ambiguous. A finished send is never repeated.
- Each occurrence raises `send_ambiguous_retry`, so we measure how often it happens before considering anything stronger.

### 2.7 Holder registration

Drafts, uploads and forwarded parts take a sweeper holder before their PUT, then commit the mailbox row that references it. Two paths would leave a holder that nothing ever releases: a crash between the hold and the commit, and a restore that rewinds an unpublished commit. The sweeper never retires a held generation, so such an object would leak forever. An accepted delivery avoids this by replaying with deterministic holder ids. Sends avoid it through the `registerSend` registration.

An attempt that stops before its `deliveries` row exists is never replayed, because the sender's retry gets a new delivery id. So a delivery's hold carries a **review date**, 7 days after it was last taken. The sweeper then looks the row up and releases the hold only if the row is absent or `done`. It moves the date before the lookup, so a failed lookup repeats and a hold taken again meanwhile stays. This hold is not provisional. A provisional hold ends by the clock alone, and accepted mail can wait longer than any clock, for example through an outage or a rollback to code that never confirms it.

The holders of drafts, uploads and forwarded parts are **provisional until a published state confirms them.** The commit that references a holder also derives a pending confirmation. After each successful publish, the `journal_flush` lane confirms the covered entries with the sweeper. A holder whose commit never existed or was rewound is never confirmed, expires, and its object follows the normal retention grace. A restore confirms entries as it applies them, because restored state is published by definition.

`PROVISIONAL_TTL` is 7 days, far longer than any normal commit-to-publish time. Losing an object needs 42 days without a successful confirmation (the TTL plus the 35-day retention grace), and `holder_confirm_stale` alerts within an hour of a confirmation falling behind a working publish. Even then `confirm` answers `lost`, which raises an alert and marks the draft or upload unusable. **A lost source never becomes MIME**: release fails the send instead (section 2.4, release step 2).

Holder ids contain the mailbox's holder scope and an id minted before the hold that no restore can rewind, such as `draft:<holderScope>:<draftId>:<revision>`, because the sweeper is per workspace.

### 2.8 Request rate limits

- **The limiter is required whenever the mail API is enabled.** There is no switch to turn it off, and a missing binding answers 503.
- It runs in `mail-web` after authentication, CSRF, access, re-authentication and every availability check, and before the missing-header check (428), the idempotency lookup and any body read. A rate-limited same-key retry answers 429 and never replays. A 429 is never stored as an idempotency result.
- Bucket keys come only from the verified session (account user, mailbox, workspace). The one exception is the undo bucket, which appends the path's `sendId` to the verified mailbox id, so a caller can spread undo requests only across its own buckets. Each send has its own undo bucket, so sends and other sends' undos never starve an undo.
- Limits are configuration in the Wrangler template, never code constants. The counters are per location and approximate, which is enough for abuse control. The account quota gate (M3-6) stays the authority for sends.
- Logs carry the bucket name and a count only.

## 3. Package decisions

Each package's acceptance criteria live in its PR and tests.

| Label | Package | PR |
|---|---|---|
| M3-0 | Provider measurements | Results below |
| R1 | Request rate limits (section 2.8) | #22 |
| R2 | Limiter verification ([tools/limiter-verify](../tools/limiter-verify/README.md)) | #28 |
| M3-1 | Timers table and one multiplexed alarm | #14 |
| P0 | Provisional holders in the sweeper (section 2.7) | #18 |
| M3-2 | Drafts, uploads and idempotency | #17 |
| M3-3 | Send state machine to the enqueue (sections 2.1 to 2.5) | #23 |
| M3-4 | MIME builder and sent copy | #21, #25, #36 |
| M3-5a, M3-5b, M3-5c | Mailbox send RPCs and ledger; consumer dispatch core; `mail-send` Worker, queues, DLQ and reconciler (section 2.4) | #35, #38, #41 |
| M3-6 | Account quota gate | #40 |
| M3-7a, M3-7b | Send-as check; sender allow-list job | #24; #31, #32 |
| M3-8 | Internal delivery (section 2.4, release step 6) | #43 |
| M3-9 | Suppression | #56 |
| M3-10 | Group From rewriting | Gated on groups |
| M3-11 | Compose UI on the send path | #57 |
| M3-12 | End-to-end matrix on the approved test route | Open (section 4) |
| M3-13 | Revocable file links | #45 |
| M3-14, M3-14b | Bounded mail parsing | #37; #48, #51 |
| M3-15a, M3-15b | Link storage config; large-attachment link uploads | #42; #46 |

### M3-0 results (2026-11-27)

- The provider caps the assembled message at 25 MiB and expanded a 25 MiB serialized message by about 1.3%. The contract cap stays 5 MiB (section 4, gate 5).
- The structured call has no separate envelope list (section 2.4, consumer step 5).
- An explicit empty `allowed_sender_addresses` list does **not** restrict senders.
- Clock skew p99 was 4.5 ms with no backward step.
- Not yet measured, so provisional until M3-12: the daily quota reset time, whether the returned `messageId` equals the delivered `Message-ID`, and how a suppressed recipient is reported.

### M3-1 timers

Timer rows are local scheduling state. They are not journalled. Each kind rebuilds its rows from journalled state in the transaction that finishes a restore. A due `journal_flush` never waits behind another kind, because multiplexing must not move the recovery boundary.

### M3-2 forwarded parts

A draft's forwarded part registers the draft as a holder of that part's object, so Trash expiry of the source cannot remove it before the draft is sent or deleted. A small part kept inside the source raw object is decoded when it is attached, and its digest and size are frozen with the send. Release checks the decoded bytes against them.

### M3-4 MIME builder

The structured request sets only `In-Reply-To` and `References` as custom headers. It never sets `Bcc`, `Sender`, `From`, `Return-Path`, `Reply-To`, `Date` or `Message-ID` in `headers`. A builder version 2 must register its own adapter, keep version 1, and test replay of each supported version from frozen inputs, because release reruns must build identical bytes (section 2.4, release step 1).

### M3-6 quota gate

The daily gate stops at 80% of the provider's daily quota, because the account's other transactional mail, such as password resets, shares it. The monthly gate stops at the approved spending ceiling. Both ceilings and the reset time are configuration. A send that hits a gate becomes `delayed` until the reset, and the operator alert fires once per day.

### M3-7 send-as and the allow-list

`from` must be an identity of the mailbox with `sendAs: 'active'`, and `active` means "in the deployed allow-list". A user-supplied `Sender`, `From`, `Return-Path` or `Reply-To` header is never accepted. `Reply-To` comes only from settings.

- No Worker variable carries the list, because a variable is capped at 5 KB, about 150 addresses. The [sender allow-list job](../tools/sender-allowlist/README.md) generates `allowed_sender_addresses` from the directory.
- A new mailbox's primary address starts `pending`, like an alias, so a new mailbox cannot send until the job runs.
- An empty list may mean unrestricted, so the job omits the `EMAIL` binding instead of deploying an empty list.
- The job promotes only addresses that the deployed version lists, and only while each row is still `pending`, so a revocation after the read is never undone.

### M3-8 internal delivery

The mailbox trusts an internal message's origin only from the `deliveries.source` column, which only the pipeline's expansion writes. It never trusts a header in the MIME. Internal copies are the stored sent copy, which never contains `Bcc`.

### M3-9 suppression

Never add or remove provider suppressions. The operator alerts receiver must accept `mail:send_suppressed` for the daily count to reach the digest.

### M3-13 and M3-15 file links

A file too large for the inline budget goes out as a link, like Apple Mail Drop: a hosted page with a sender-chosen expiry, revocable one link at a time, with the file in an S3-compatible bucket.

- **No built-in provider.** The operator configures storage, and a workspace admin can add an override ([packages/link-storage](../packages/link-storage/README.md)).
- **The Worker streams every byte.** Compose sends 16 MiB parts to the mail Worker, which streams them to the bucket as multipart parts. The browser never talks to the provider, so no provider CORS is needed. Never issue presigned URLs without a design change. No Durable Object ever holds file bytes.
- **Links are frozen with the send.** The URL base, token, name, size and `expiresAt = dateAt + N days` are frozen at `sendDraft`, so the printed date and replayed bytes agree. A link goes live once the release is published.
- **Liveness always comes from the mailbox Durable Object**, on every download request. Every link needs at least 1 hour of life when the send is claimed and again at `authorizeDispatch`. Otherwise external recipients end `failed` with `link_expired` and no `EMAIL` call. For internal recipients the floor is part of the handoff decision. `revokeLink` waits for the publish barrier before it answers.
- **The link host is its own registrable domain**, separate from the webmail and the content origin, so a Safe Browsing flag on one link cannot block reading mail. A delivered URL never changes, so a host stays served while it has live links.
- **Download limits count bytes served** per link, charged at each response's `Content-Length`. An IP-keyed rate limit runs before any lookup.
- **Downloads are always forced** (`attachment`, `application/octet-stream`). There is no virus scanning in version 1. Tokens never appear in logs.
- **An upload belongs to one draft lineage.** Another lineage gets 409 `upload_in_use` and must re-upload. Objects are neither shared nor copied.

## 4. Enablement gates

Before `MAIL_SEND_ENABLED` turns on in a deployed environment:

1. R2's configuration check and step 1 probe pass for that environment. R2's step 2 HTTP check runs right after the flag turns on, with user access still closed, and its receipt completes the enablement. `MAIL_DRAFT_UPLOADS_ENABLED` needs this gate too.
2. The provisional M3-0 items are measured on the approved test route, and M3-12 passes with no lost message.
3. The `send` and `send-dlq` queues exist, and the sender allow-list job's first run in that environment has listed the senders.
4. Every intermittent CI failure in a send-path or holder-release test is root-caused, with a test that fails first if it was a product race.
5. The owner approves turning sending on in production.

Before `outboundMessageBytes` rises above 5 MiB in any environment, the outbound MIME serializer and the mail parser each measure at or under a 64 MiB peak at the new limit, and M3-12 has measured the provider's expansion of a large non-ASCII body.

## 5. Security review checklist

A change to the send path keeps these invariants:

1. **Send-as.** `from` cannot be spoofed through a display name, an encoded word or a header. A removed alias or a reassigned mailbox cannot send after the undo window, including a `delayed` send's later attempts. Every sender check is the one directory statement.
2. **Header injection.** A control character is refused with `invalid_header` in every name, address and subject, and with `invalid_request` in file and link names. A header cannot add recipients.
3. **Cross-mailbox references.** `inReplyTo`, `forwardOf`, forwarded parts and uploads resolve only inside the session's mailbox. Idempotency keys are scoped per mailbox.
4. **Durability.** No path loses a send between `pending` and a terminal state. Every holder is taken before its PUT and released only when its owner no longer needs the object. No `send()` starts after its authorization window, and no window ends later than the published `lease_until`. A stale fence never records a failure or a retry.
5. **Quota.** One mailbox cannot pass the daily gate, and concurrency cannot pass the monthly ceiling. A retry never releases a kept charge.
6. **Rate limits.** Bucket keys come only from verified identities and the request's own path ids. A missing binding fails closed.
7. **Copies.** Internal delivery is trusted only from `deliveries.source`. No stored or delivered MIME contains Bcc recipients.
8. **Secrets.** No message content, subject, address or token in logs, alerts or errors. `EMAIL` and storage credentials are never echoed.
9. **Input bounds.** Every limit in `LIMITS` is enforced server-side before any storage write.
