<script module lang="ts">
  import type { Draft, DraftAttachment, DraftAttachmentRef, DraftInput } from '@riaklo/mail-contract';
  import type { MailAttempt } from './mail-action';
  export type ComposeDraft = Draft | (Omit<DraftInput, 'attachments'> & { attachments: DraftAttachment[] });
  /** The whole form, so edits kept across a session expiry carry every draft field. */
  export type DraftEdits = FormEdits & { lostSend?: LostSend };
  type FormEdits = ComposeDraft & { toText: string; ccText: string; bccText: string };
  /** A send whose reply never arrived. The server may have accepted it, so only the same key may repeat it. */
  type LostSend = {
    savedInput: string;
    attempt: MailAttempt | undefined;
    draft?: Pick<Draft, 'id' | 'revision' | 'updatedAt'>;
  };
</script>

<script lang="ts">
  import HardDrive from '@lucide/svelte/icons/hard-drive';
  import Paperclip from '@lucide/svelte/icons/paperclip';
  import Trash2 from '@lucide/svelte/icons/trash';
  import X from '@lucide/svelte/icons/x';
  import { onMount, type Snippet } from 'svelte';
  import { attachmentBudget, isMailApiError, LIMITS, type AddressInput, type Identity, type Limits, type MailService, type Send } from '@riaklo/mail-contract';
  import { mailAction } from './mail-action';

  let { initial, restoredEdits, quotedTextTruncated, identities, api, m3, draftUploads, fileLinks = false, limits = LIMITS, onClose, onStatus, onSent, sendNotices }: {
    initial: ComposeDraft; restoredEdits?: DraftEdits; quotedTextTruncated: boolean; identities: Identity[]; api: MailService; m3: boolean;
    draftUploads: boolean; fileLinks?: boolean; limits?: Limits;
    onClose: () => void; onStatus: (message: string) => void;
    onSent: (send: Send, subject: string, keyboard: boolean) => void; sendNotices: Snippet;
  } = $props();
  const addressText = (items: AddressInput[]) => items.map(({ email }) => email).join(', ');
  function start(value: ComposeDraft): FormEdits {
    return { ...value, toText: addressText(value.to), ccText: addressText(value.cc), bccText: addressText(value.bcc), attachments: [...value.attachments] };
  }
  function startInitial() {
    const { lostSend, ...edits }: DraftEdits = restoredEdits ?? start(initial);
    return { lostSend, edits };
  }
  const { lostSend, edits } = startInitial();
  let form = $state<FormEdits>(edits);
  export function snapshotEdits(): DraftEdits {
    const snapshot: DraftEdits = $state.snapshot(form);
    if (sending || sendUnconfirmed) {
      snapshot.lostSend = savedInput ? { savedInput, attempt: submission.current() } : lostSend;
    }
    return snapshot;
  }
  function initiallyShowCc() { return Boolean(form.ccText || form.bccText); }
  let ccVisible = $state(initiallyShowCc());
  let pending = $state(false);
  let error = $state(lostSend ? 'Send could not be confirmed. Retry send to check its status.' : '');
  let conflict = $state(false);
  let modal: HTMLDialogElement;
  const create = mailAction();
  const submission = mailAction(lostSend?.attempt);
  let savedInput: string | undefined;
  let sending = false;
  let sendUnconfirmed = $state(!!lostSend);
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
  onMount(() => { modal.showModal(); });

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
  async function persist(reuseInput?: string, retryDraft?: LostSend['draft']) {
    const body = input();
    const fingerprint = JSON.stringify(body);
    const target = retryDraft ?? form;
    if ('id' in target && reuseInput === fingerprint) return target;
    const saved = 'id' in target ? await api.replaceDraft(target.id, body, { ifMatch: target.revision })
      : await api.createDraft(body, create.options(body));
    form = { ...form, id: saved.id, revision: saved.revision, updatedAt: saved.updatedAt };
    savedInput = fingerprint;
    sendUnconfirmed = false;
    return saved;
  }
  // The server also answers not_found for a missing attachment, so ask for the draft itself.
  async function draftFailure(cause: unknown, retryId?: string) {
    failure(cause);
    const id = 'id' in form ? form.id : retryId;
    if (!id || !isMailApiError(cause, 'not_found')) return;
    try { await api.getDraft(id); }
    catch (missing) {
      if (!isMailApiError(missing, 'not_found')) return;
      if ('id' in form) {
        const { id: _id, revision: _revision, updatedAt: _updatedAt, ...edits } = form;
        form = edits;
      }
      create.clear();
      savedInput = undefined;
      sendUnconfirmed = false;
      error = 'This draft was already sent or discarded. Check Sent before you send it again. To keep this text, save it as a new draft.';
    }
  }
  async function save() {
    if (pending || conflict) return;
    if (sendUnconfirmed && savedInput === JSON.stringify(input())) {
      onStatus('Send status could not be confirmed. Check Sent or Drafts.');
      finish();
      return;
    }
    pending = true; error = '';
    try {
      await persist();
      onStatus('Draft saved.'); finish();
    } catch (cause) { await draftFailure(cause); }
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
    const retry = sendUnconfirmed && !savedInput ? lostSend : undefined;
    try {
      const { id, revision } = await persist(savedInput ?? retry?.savedInput, retry?.draft);
      try {
        sending = true;
        const sent = await api.sendDraft(id, { ...submission.options({ id, revision }), ifMatch: revision });
        onSent(sent, body.subject, event.detail === 0);
        finish();
      } catch (cause) {
        sending = false;
        if (!isMailApiError(cause) || cause.code === 'internal' || cause.code === 'idempotency_in_progress' ||
          (cause.status >= 500 && cause.status !== 501)) sendUnconfirmed = true;
        else if (cause.status === 422 && cause.code !== 'idempotency_key_reused') sendUnconfirmed = false;
        await draftFailure(cause, id);
        if (sendUnconfirmed && !conflict) error = 'Send could not be confirmed. Retry send to check its status.';
      }
    } catch (cause) { await draftFailure(cause, retry?.draft?.id); }
    finally { pending = false; }
  }
  async function reload() {
    const id = 'id' in form ? form.id : lostSend?.draft?.id;
    if (pending || !id) return;
    pending = true;
    try {
      form = start(await api.getDraft(id));
      savedInput = undefined;
      sendUnconfirmed = false;
      ccVisible = !!form.ccText || !!form.bccText;
      error = ''; conflict = false;
    } catch (cause) { error = cause instanceof Error ? cause.message : 'Could not reload the draft.'; }
    finally { pending = false; }
  }
  async function discard() {
    if (pending || conflict) return;
    pending = true; error = '';
    try {
      if ('id' in form) await api.deleteDraft(form.id, { ifMatch: form.revision });
      onStatus('Draft discarded.'); finish();
    } catch (cause) { failure(cause); }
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
    <textarea aria-label="Message body" class="compose-body" disabled={pending} bind:value={form.body}></textarea>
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
    {#if quotedTextTruncated}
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
        aria-describedby={[!m3 ? 'send-availability' : '', budgetWarning ? 'attachment-budget' : '', quotedTextTruncated ? 'quoted-truncated' : ''].filter(Boolean).join(' ') || undefined}
        onclick={send}>{sendUnconfirmed ? 'Retry send' : 'Send'}</button>
      <label class="file-picker icon" title="Upload attachments"><Paperclip size={20} /><input type="file" multiple aria-label="Upload attachments" disabled={pending || (!draftUploads && !fileLinks)} onchange={addFiles} /></label>
      <button class="icon" type="button" aria-label="Attach from Drive" disabled><HardDrive size={20} /></button>
      <span class="toolbar-spacer"></span><button class="pill" type="button" disabled={pending || conflict} onclick={save}>Save draft</button>
      <button class="icon" type="button" aria-label="Discard draft" disabled={pending || conflict} onclick={discard}><Trash2 size={19} /></button>
    </footer>
  </form>
</dialog>
