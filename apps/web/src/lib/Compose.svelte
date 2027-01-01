<script module lang="ts">
  import type { Draft, DraftAttachment, DraftAttachmentRef, DraftInput } from '@riaklo/mail-contract';
  import type { MailAttempt } from './mail-action';
  import { createQuoteHistory, type QuoteRange } from './compose-quote';
  export type ComposeDraft = Draft | (Omit<DraftInput, 'attachments'> & { attachments: DraftAttachment[] });
  /** The whole form, so edits kept across a session expiry carry every draft field. */
  export type DraftEdits = FormEdits & { quoteRanges?: QuoteRange[]; lostSave?: MailAttempt; replacement?: Promise<Draft>; lostSend?: LostSend };
  type FormEdits = ComposeDraft & { toText: string; ccText: string; bccText: string };
  /** A send whose reply never arrived. The server may have accepted it, so only the same key may repeat it. */
  type LostSend = { savedInput: string | undefined; attempt: MailAttempt | undefined; refused: Promise<boolean> | undefined };
</script>

<script lang="ts">
  import HardDrive from '@lucide/svelte/icons/hard-drive';
  import Paperclip from '@lucide/svelte/icons/paperclip';
  import Trash2 from '@lucide/svelte/icons/trash';
  import X from '@lucide/svelte/icons/x';
  import { onMount, type Snippet } from 'svelte';
  import { attachmentBudget, isMailApiError, LIMITS, type AddressInput, type Identity, type Limits, type MailApiError, type MailService, type Send } from '@riaklo/mail-contract';
  import { mailAction } from './mail-action';

  let { initial, restoredEdits, openQuote, saveQuote, identities, api, m3, draftUploads, fileLinks = false, limits = LIMITS, onClose, onStatus, onSent, sendNotices }: {
    initial: ComposeDraft; restoredEdits?: DraftEdits; openQuote: (draft: ComposeDraft) => QuoteRange[]; saveQuote: (draft: Draft, ranges: QuoteRange[]) => void; identities: Identity[]; api: MailService; m3: boolean;
    draftUploads: boolean; fileLinks?: boolean; limits?: Limits;
    onClose: () => void; onStatus: (message: string) => void;
    onSent: (send: Send, subject: string, keyboard: boolean) => void; sendNotices: Snippet;
  } = $props();
  const addressText = (items: AddressInput[]) => items.map(({ email }) => email).join(', ');
  function start(value: ComposeDraft): FormEdits {
    return { ...value, toText: addressText(value.to), ccText: addressText(value.cc), bccText: addressText(value.bcc), attachments: [...value.attachments] };
  }
  function startInitial() {
    const { lostSave, replacement, lostSend, quoteRanges, ...edits }: DraftEdits = restoredEdits ?? start(initial);
    return { lostSave, replacement, lostSend, edits, ranges: quoteRanges ?? openQuote(edits) };
  }
  const { lostSave, replacement: earlierReplacement, lostSend, edits, ranges } = startInitial();
  let replacement = earlierReplacement;
  let form = $state<FormEdits>(edits);
  let quoteRanges = $state.raw(ranges);
  const showTruncationWarning = $derived(quoteRanges.length > 0);
  const quoteHistory = createQuoteHistory();
  let selectionStart: number | undefined;
  function beforeEdit(field: HTMLTextAreaElement) {
    // A replacement may start with the same letters as the selected quote.
    // Whole-body rewrites (including prefix stripping) need the text diff.
    selectionStart = field.selectionStart || field.selectionEnd < field.value.length ? field.selectionStart : undefined;
  }
  function editBody(event: Event & { currentTarget: HTMLTextAreaElement }) {
    const { value, selectionStart: caret } = event.currentTarget;
    const type = event instanceof InputEvent ? event.inputType : undefined;
    quoteRanges = quoteHistory.edit(quoteRanges, form.body, value, caret, type, selectionStart);
    selectionStart = undefined;
    form.body = value;
  }
  export function snapshotEdits(): DraftEdits {
    const saveOpen = !('id' in form) && (creating || createUnconfirmed);
    const sendOpen = sending || sendUnconfirmed;
    return {
      ...$state.snapshot(form),
      quoteRanges,
      replacement,
      ...(saveOpen && { lostSave: create.current() }),
      ...(sendOpen && { lostSend: { savedInput, attempt: submission.current(), refused: sendRefused } }),
    };
  }
  function initiallyShowCc() { return Boolean(form.ccText || form.bccText); }
  let ccVisible = $state(initiallyShowCc());
  let pending = $state(false);
  const startError = lostSend ? 'Send could not be confirmed. Retry send to check its status.' : '';
  let error = $state(startError);
  let conflict = $state(false);
  let modal: HTMLDialogElement;
  const create = mailAction(lostSave);
  const submission = mailAction(lostSend?.attempt);
  let savedInput = lostSend?.savedInput;
  // Only an answer to this Compose's own request ends these. An earlier Compose's request can still be refused meanwhile.
  let creating = false;
  let createUnconfirmed = !!lostSave;
  let sending = false;
  let closed = false;
  /** Whether an earlier Compose sent the stored draft, so that it may be gone or changed since. */
  let recovered = !!lostSend;
  let sendUnconfirmed = $state(!!lostSend);
  /** Whether the server refused the latest send while no earlier one was open, so that nothing went out. */
  let sendRefused = lostSend?.refused;
  const restoring = earlierReplacement?.then(saved => {
    if (!('id' in form) || form.id !== saved.id) return;
    acceptSave(saved);
    if (error === startError) error = '';
  }).finally(() => { replacement = undefined; });
  void restoring?.catch(failure);
  // The reply can arrive after Compose closed and reopened.
  void lostSend?.refused?.then(refused => {
    if (!refused || sendRefused !== lostSend.refused) return;
    sendUnconfirmed = false;
    if (error === startError) error = '';
  });
  const inline = $derived(form.attachments.filter(file => file.kind === 'upload' || file.kind === 'message'));
  const inlineBytes = $derived(inline.reduce((n, file) => n + file.size, 0));
  const linkCount = $derived(form.attachments.filter(file => file.kind === 'file_link').length);
  const outboundBody = $derived([form.body, ...form.attachments.flatMap(file => file.kind === 'link' ? [`${file.name}: ${file.url}`] : [])].join('\r\n'));
  const budget = $derived(attachmentBudget(limits, outboundBody, linkCount));
  const budgetWarning = $derived((m3 || draftUploads || fileLinks) && (inlineBytes > budget || (budget === 0 && Boolean(form.body))));
  let customExpiry = $state<Record<string, boolean>>({});
  function expiryChoice(file: Extract<DraftAttachment, { kind: 'file_link' }>) {
    return customExpiry[file.linkUploadId] || (typeof file.expiry === 'number' && ![7, 30, 90].includes(file.expiry)) ? 'custom' : String(file.expiry);
  }
  function chooseExpiry(file: Extract<DraftAttachment, { kind: 'file_link' }>, value: string) {
    customExpiry[file.linkUploadId] = value === 'custom';
    file.expiry = value === 'never' ? 'never' : value === 'custom' ? (typeof file.expiry === 'number' ? file.expiry : 30) : Number(value);
  }
  async function addFiles(event: Event) {
    const picker = event.currentTarget as HTMLInputElement;
    const selected = [...(picker.files ?? [])];
    picker.value = '';
    if (pending || (!draftUploads && !fileLinks) || !selected.length) return;
    pending = true; error = '';
    try {
      for (const file of selected) {
        const canUpload = draftUploads && inline.length < limits.attachmentsPerMessage &&
          file.size <= limits.uploadBytes && inlineBytes + file.size <= limits.outboundMessageBytes;
        if (canUpload && (!fileLinks || file.size <= budget - inlineBytes)) {
          const upload = await api.createUpload({ name: file.name, type: file.type || 'application/octet-stream', bytes: file }, { idempotencyKey: crypto.randomUUID() });
          form.attachments.push({ kind: 'upload', uploadId: upload.id, name: upload.name, type: upload.type, size: upload.size });
        } else {
          if (!fileLinks) throw new Error(inline.length >= limits.attachmentsPerMessage
            ? `You can attach up to ${limits.attachmentsPerMessage} files.`
            : 'This file is too large to upload as an attachment.');
          if (linkCount >= limits.fileLinksPerMessage) throw new Error('Too many download links on this draft.');
          if (inlineBytes > attachmentBudget(limits, outboundBody, linkCount + 1)) {
            throw new Error('This draft is too large with a download link. Shorten the message or remove an inline attachment and try again.');
          }
          const upload = await api.createLinkUpload({ name: file.name, size: file.size }, { idempotencyKey: crypto.randomUUID() });
          try {
            for (let i = 0; i < upload.parts; i++) {
              const part = { bytes: file.slice(i * upload.partSize, (i + 1) * upload.partSize) };
              try { await api.putLinkPart(upload.id, i + 1, part); }
              catch { await api.putLinkPart(upload.id, i + 1, part); }
            }
            const complete = await api.completeLinkUpload(upload.id);
            form.attachments.push({ kind: 'file_link', linkUploadId: complete.id, name: complete.name, size: complete.size, expiry: limits.linkExpiryDefaultDays });
          } catch (cause) {
            void api.deleteLinkUpload(upload.id).catch(() => {});
            throw cause;
          }
        }
      }
    } catch (cause) { failure(cause); }
    finally { pending = false; }
  }
  function addresses(value: string, original: AddressInput[]) {
    if (value === addressText(original)) return original.map((item) => ({ ...item }));
    return value.split(/[,;\n]/).map((item) => item.trim()).filter(Boolean).map((email) => ({ email }));
  }
  onMount(() => { modal.showModal(); return () => { closed = true; }; });

  function attachmentRef(attachment: DraftAttachment): DraftAttachmentRef {
    if (attachment.kind === 'upload') return { kind: attachment.kind, uploadId: attachment.uploadId };
    if (attachment.kind === 'message') return { kind: attachment.kind, messageId: attachment.messageId, part: attachment.part };
    if (attachment.kind === 'file_link') return { kind: attachment.kind, linkUploadId: attachment.linkUploadId, expiry: attachment.expiry };
    return { kind: attachment.kind, url: attachment.url, name: attachment.name };
  }
  function attachmentKey(file: DraftAttachment) {
    if (file.kind === 'file_link') return `file_link:${file.linkUploadId}`;
    return file.kind === 'upload' ? `upload:${file.uploadId}` : file.kind === 'message' ? `message:${file.messageId}:${file.part}` : `link:${file.url}`;
  }
  function input(): DraftInput {
    return {
      inReplyTo: form.inReplyTo, forwardOf: form.forwardOf, from: form.from, subject: form.subject,
      to: addresses(form.toText, form.to), cc: addresses(form.ccText, form.cc), bcc: addresses(form.bccText, form.bcc), body: form.body,
      attachments: form.attachments.map(attachmentRef),
    };
  }
  /** Without a definite refusal, the server may have done what was asked. */
  function wasRefused(cause: unknown): cause is MailApiError {
    return isMailApiError(cause) && cause.code !== 'internal' && cause.code !== 'idempotency_in_progress' &&
      (cause.status < 500 || cause.status === 501);
  }
  async function createDraft(body: DraftInput) {
    creating = true;
    try {
      const saved = await api.createDraft(body, { ...create.options(body), onAnswer: () => { creating = false; } });
      createUnconfirmed = false;
      return saved;
    } catch (cause) {
      if (!wasRefused(cause)) createUnconfirmed = true;
      // The server answers 401, 403 and 429 before it looks at the key, so they say nothing about an earlier try.
      else if (![401, 403, 429].includes(cause.status)) createUnconfirmed = false;
      throw cause;
    } finally { creating = false; }
  }
  /**
   * The earlier text may already be a draft. Finish that save, so that this text replaces it instead of adding a second draft.
   * The server repeats its first answer, even when another tab has since changed or removed the draft. Only the replace shows that.
   */
  async function finishEarlierSave(fingerprint: string) {
    const earlier = create.current();
    if ('id' in form || !createUnconfirmed || !earlier) return;
    try {
      const { id, revision, updatedAt } = await createDraft(JSON.parse(earlier.fingerprint));
      form = { ...form, id, revision, updatedAt };
      savedInput = earlier.fingerprint;
    } catch (cause) { if (createUnconfirmed || earlier.fingerprint === fingerprint) throw cause; }
    if (closed) throw new Error('Compose closed before the draft was saved.');
  }
  function failure(cause: unknown) {
    conflict = isMailApiError(cause, 'revision_mismatch');
    if (conflict) error = 'This draft changed elsewhere. Copy any edits you want to keep before reloading the saved draft.';
    else if (isMailApiError(cause) && (cause.status === 401 || cause.status === 403)) {
      error = 'Your draft is still open. Try again when your mail session is ready.';
    } else if (isMailApiError(cause, 'message_too_large')) error = 'This message is too large to send. Shorten it or remove an attachment and try again.';
    else if (!draftUploads && form.attachments.length && isMailApiError(cause, 'not_implemented')) error = 'Draft attachments are not available yet. Remove the attachments to save this draft.';
    else error = cause instanceof Error ? cause.message : 'This action did not complete.';
  }
  let finished = false;
  function finish() { finished = true; modal.close(); onClose(); }
  // A repeated Escape or Back closes a dialog even when its cancel event was prevented.
  function stayOpen() { if (!finished) modal.showModal(); }
  function acceptSave(saved: Draft, fingerprint?: string) {
    form = { ...form, id: saved.id, revision: saved.revision, updatedAt: saved.updatedAt };
    savedInput = fingerprint;
    sendUnconfirmed = recovered = false;
  }
  async function waitForReplacement() {
    await restoring;
    if (closed) throw new Error('Compose closed before the draft was saved.');
  }
  async function persist(reuseSaved = false) {
    if (replacement) await waitForReplacement();
    const body = input();
    const fingerprint = JSON.stringify(body);
    await finishEarlierSave(fingerprint);
    if (reuseSaved && 'id' in form && savedInput === fingerprint) return form;
    let saved: Draft;
    if ('id' in form) {
      replacement = api.replaceDraft(form.id, body, { ifMatch: form.revision });
      try { saved = await replacement; }
      finally { replacement = undefined; }
    } else saved = await createDraft(body);
    saveQuote(saved, quoteRanges);
    acceptSave(saved, fingerprint);
    return saved;
  }
  const draftGoneError = 'This draft was already sent or discarded. Check Sent before you send it again. To keep this text, save it as a new draft.';
  // The server also answers not_found for a missing attachment, so ask for the draft itself.
  async function forgetMissingDraft(cause: unknown): Promise<boolean> {
    if (!('id' in form) || !isMailApiError(cause, 'not_found')) return false;
    try { await api.getDraft(form.id); return false; }
    catch (missing) { if (!isMailApiError(missing, 'not_found')) return false; }
    const { id: _id, revision: _revision, updatedAt: _updatedAt, ...edits } = form;
    form = edits;
    create.clear();
    savedInput = undefined;
    sendUnconfirmed = recovered = false;
    return true;
  }
  async function draftFailure(cause: unknown) {
    failure(cause);
    if (await forgetMissingDraft(cause)) error = draftGoneError;
  }
  async function save() {
    if (pending || conflict) return;
    if (sendUnconfirmed && !recovered && savedInput === JSON.stringify(input())) {
      onStatus('Send status could not be confirmed. Check Sent or Drafts.');
      finish();
      return;
    }
    pending = true; error = '';
    let replacesMissing = false;
    try {
      try { await persist(); }
      catch (cause) {
        // Compose already said that the send is unconfirmed, so this click may keep the text as a new draft.
        replacesMissing = recovered && await forgetMissingDraft(cause);
        if (!replacesMissing) throw cause;
        await persist();
      }
      onStatus('Draft saved.'); finish();
    } catch (cause) {
      await draftFailure(cause);
      if (replacesMissing) error = draftGoneError;
    }
    finally { pending = false; }
  }
  async function send(event: MouseEvent) {
    if (pending || conflict || !m3) return;
    const body = input();
    if (!body.to.length && !body.cc.length && !body.bcc.length) {
      error = 'Add at least one recipient.';
      return;
    }
    if (!identities.some(identity => identity.email === body.from && identity.sendAs === 'active')) {
      error = 'Choose a From address that can send mail.';
      return;
    }
    pending = true; error = '';
    try {
      const { id, revision } = await persist(true);
      // Compose handed its text over when it closed, so only a new click may send it.
      if (closed) return;
      try {
        sending = true;
        const earlierOpen = sendUnconfirmed;
        const reply = api.sendDraft(id, { ...submission.options({ id, revision }), ifMatch: revision, onAnswer: () => { sending = false; } });
        sendRefused = reply.then(() => false, cause => !earlierOpen && wasRefused(cause));
        const sent = await reply;
        onSent(sent, body.subject, event.detail === 0);
        finish();
      } catch (cause) {
        sending = false;
        if (!wasRefused(cause)) sendUnconfirmed = true;
        else if (cause.status === 422 && cause.code !== 'idempotency_key_reused') sendUnconfirmed = false;
        await draftFailure(cause);
        if (sendUnconfirmed && !conflict) error = 'Send could not be confirmed. Retry send to check its status.';
      }
    } catch (cause) { await draftFailure(cause); }
    finally { pending = false; }
  }
  async function reload() {
    if (pending || !('id' in form)) return;
    pending = true;
    try {
      form = start(await api.getDraft(form.id));
      quoteRanges = openQuote(form);
      quoteHistory.clear();
      savedInput = undefined;
      sendUnconfirmed = recovered = false;
      ccVisible = !!form.ccText || !!form.bccText;
      error = ''; conflict = false;
    } catch (cause) { error = cause instanceof Error ? cause.message : 'Could not reload the draft.'; }
    finally { pending = false; }
  }
  async function discard() {
    if (pending || conflict) return;
    pending = true; error = '';
    try {
      if (replacement) await waitForReplacement();
      if ('id' in form) {
        await api.deleteDraft(form.id, { ifMatch: form.revision });
        onStatus('Draft closed.');
      } else onStatus('Draft discarded.');
      finish();
    } catch (cause) {
      if (await forgetMissingDraft(cause)) {
        onStatus('This draft was already sent or discarded.');
        finish();
      } else failure(cause);
    }
    finally { pending = false; }
  }
</script>

<dialog class="modal compose" aria-labelledby="compose-title" bind:this={modal} onclose={stayOpen} oncancel={(event) => { event.preventDefault(); if (conflict && !pending) finish(); else void save(); }}>
  <form onsubmit={(event) => event.preventDefault()}>
    <header class="compose-head"><h2 id="compose-title">New message</h2><button class="icon" type="button" aria-label={conflict ? 'Close without saving changes' : 'Close and save draft'} disabled={pending} onclick={() => conflict ? finish() : save()}><X size={19} /></button></header>
    <div class="compose-fields">
      <label class="compose-field">From<select disabled={pending} bind:value={form.from}>{#each identities as identity (identity.email)}<option value={identity.email}>{identity.name} &lt;{identity.email}&gt;{identity.sendAs === 'pending' ? ' (pending)' : ''}</option>{/each}</select></label>
      <div class="recipient-row"><label class="compose-field">To<input type="text" inputmode="email" autocomplete="off" disabled={pending} bind:value={form.toText} /></label><button type="button" class="link-button" aria-expanded={ccVisible} onclick={() => ccVisible = !ccVisible}>Cc and Bcc</button></div>
      {#if ccVisible}
        <label class="compose-field">Cc<input type="text" inputmode="email" autocomplete="off" disabled={pending} bind:value={form.ccText} /></label>
        <label class="compose-field">Bcc<input type="text" inputmode="email" autocomplete="off" disabled={pending} bind:value={form.bccText} /></label>
      {/if}
      <label class="compose-field">Subject<input disabled={pending} bind:value={form.subject} /></label>
    </div>
    <textarea aria-label="Message body" class="compose-body" disabled={pending}
      onbeforeinput={(event) => beforeEdit(event.currentTarget)} oninput={editBody} value={form.body}></textarea>
    {#if form.attachments.some(file => file.kind === 'file_link')}
      <p class="notice" role="status">Files that do not fit are shared as download links.</p>
    {/if}
    {#if form.attachments.length}
      <ul class="compose-files" aria-label="Attached files">
        {#each form.attachments as file, index (`${attachmentKey(file)}:${index}`)}
          <li>
            <Paperclip size={15} /><span>{file.name}{file.kind === 'link' ? ' (Drive link)' : file.kind === 'file_link' ? ' (download link)' : ''}</span>
            {#if file.kind === 'file_link' && fileLinks}
              <select aria-label={`Expiry for ${file.name}`} value={expiryChoice(file)} disabled={pending} onchange={(event) => chooseExpiry(file, event.currentTarget.value)}>
                <option value="7">7 days</option><option value="30">30 days</option><option value="90">90 days</option>
                <option value="never">Never</option><option value="custom">Custom</option>
              </select>
              {#if expiryChoice(file) === 'custom'}
                <input aria-label={`Expiry days for ${file.name}`} type="number" min="1" max={limits.linkExpiryMaxDays} step="1" disabled={pending}
                  value={file.expiry} onchange={(event) => {
                    const days = event.currentTarget.valueAsNumber;
                    if (Number.isInteger(days) && days >= 1 && days <= limits.linkExpiryMaxDays) file.expiry = days;
                    else event.currentTarget.value = String(file.expiry);
                  }} />
              {/if}
            {/if}
            <button type="button" class="icon" aria-label={`Remove ${file.name}`} disabled={pending} onclick={() => form.attachments.splice(index, 1)}><X size={16} /></button>
          </li>
        {/each}
      </ul>
    {/if}
    {#if showTruncationWarning}
      <p id="quoted-truncated" class="notice warning form-error" role="status">The quoted text was cut off. The end of the original message is not included.</p>
    {/if}
    {#if error}<p class="notice warning form-error" role="alert">{error}</p>{/if}
    {#if conflict}<button class="pill" type="button" disabled={pending} onclick={reload}>Reload saved draft</button>{/if}
    {#if budgetWarning}
      <p id="attachment-budget" class="notice warning">This message may be too large to send. Shorten it or remove an attachment.</p>
    {/if}
    {#if !m3}<p id="send-availability" class="compose-availability muted">Sending not available yet</p>{/if}
    {@render sendNotices()}
    <footer class="compose-actions">
      <button class="pill primary" type="button" disabled={!m3 || pending || conflict}
        aria-describedby={[!m3 ? 'send-availability' : '', budgetWarning ? 'attachment-budget' : '', showTruncationWarning ? 'quoted-truncated' : ''].filter(Boolean).join(' ') || undefined}
        onclick={send}>{sendUnconfirmed ? 'Retry send' : 'Send'}</button>
      <label class="file-picker icon" title="Upload attachments"><Paperclip size={20} /><input type="file" multiple aria-label="Upload attachments" disabled={pending || (!draftUploads && !fileLinks)} onchange={addFiles} /></label>
      <button class="icon" type="button" aria-label="Attach from Drive" disabled><HardDrive size={20} /></button>
      <span class="toolbar-spacer"></span><button class="pill" type="button" disabled={pending || conflict} onclick={save}>Save draft</button>
      <button class="icon" type="button" aria-label="Discard draft" disabled={pending || conflict} onclick={discard}><Trash2 size={19} /></button>
    </footer>
  </form>
</dialog>
