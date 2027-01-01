<script lang="ts">
  import '@fontsource-variable/ibm-plex-sans';
  import 'suite-shell/styles.css';
  import '#lib/mail.css';
  import { pushState, replaceState } from '$app/navigation';
  import { page } from '$app/state';
  import { TopBar } from 'suite-shell';
  // Import per icon so cold Vite SSR does not load the entire Lucide catalog.
  import Archive from '@lucide/svelte/icons/archive';
  import File from '@lucide/svelte/icons/file';
  import Inbox from '@lucide/svelte/icons/inbox';
  import Mail from '@lucide/svelte/icons/mail';
  import OctagonAlert from '@lucide/svelte/icons/octagon-exclamation-point';
  import Paperclip from '@lucide/svelte/icons/paperclip';
  import Pencil from '@lucide/svelte/icons/pencil';
  import Plus from '@lucide/svelte/icons/plus';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import Search from '@lucide/svelte/icons/search';
  import Send from '@lucide/svelte/icons/send';
  import Shield from '@lucide/svelte/icons/shield';
  import Star from '@lucide/svelte/icons/star';
  import Tag from '@lucide/svelte/icons/tag';
  import Trash2 from '@lucide/svelte/icons/trash';
  import { onMount, tick } from 'svelte';
  import { ROUTES, createHttpMailService, isMailApiError, MailSessionTimeoutError, type AdminMailbox, type Conversation, type Draft, type Identity, type Label, type MailApiError, type MailboxPage, type MessageAttachment, type Operation, type Send as MailSend, type Session, type Settings, type ThreadChange, type ThreadQuery, type ThreadSummary, type View, type ViewList } from '@riaklo/mail-contract';
  import Compose, { type ComposeDraft, type DraftEdits } from '#lib/Compose.svelte';
  import MailSettings from '#lib/MailSettings.svelte';
  import MailAdmin from '#lib/MailAdmin.svelte';
  import ThreadView from '#lib/ThreadView.svelte';
  import SuppressedRecipients from '#lib/SuppressedRecipients.svelte';
  import { contentFrameUrl } from '#lib/content-origin.ts';
  import { mailAction } from '#lib/mail-action.ts';
  import { driveSaveKey, driveSaveSettled } from '#lib/drive-saves.ts';
  import { sendStatusLabel } from '#lib/send-status.ts';
  import { composeDraft, createTruncatedQuoteTracker, type ComposeMode, type QuotableMessage } from '#lib/compose-quote.ts';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  const links = [
    { key: 'inbox', text: 'Inbox', icon: Inbox }, { key: 'starred', text: 'Starred', icon: Star },
    { key: 'sent', text: 'Sent', icon: Send }, { key: 'drafts', text: 'Drafts', icon: File },
    { key: 'all', text: 'All mail', icon: Mail }, { key: 'spam', text: 'Spam', icon: OctagonAlert }, { key: 'trash', text: 'Trash', icon: Trash2 }
  ] as const;
  type UiView = typeof links[number]['key'] | 'search' | 'label';
  let view = $state<UiView>('inbox');
  let labelId = $state<string>();
  let navOpen = $state(false);
  let navCollapsed = $state(false);
  let mounted = $state(false);
  // A refused request takes the mailbox away until a session read confirms the change. The type keeps that state apart from a known mailbox.
  type PageSession = Session & (
    | { mailbox: NonNullable<Session['mailbox']>; mailboxUnconfirmed?: undefined }
    | { mailbox?: undefined; mailboxUnconfirmed?: true }
  );
  let session = $state<PageSession>();
  const sessionReads = new AbortController();
  const quietUpdateRefusals = new WeakSet<MailApiError>();
  const api = createHttpMailService({
    sessionTimeoutMs: 10_000,
    sessionSignal: sessionReads.signal,
    // Navigation can outlive a session check or run while a save prepares
    // its keys. Ownership follows the access scope, independent of the view.
    expectedMailbox: () => session,
    onProblem: (failure, operation, late) => {
      if (!mounted) return;
      if (late) void recheckMailbox(failure, operation);
      else handleProblem(failure, operation);
    },
  });
  let labels = $state<Label[]>([]);
  let views = $state<ViewList>();
  let rows = $state<ThreadSummary[]>([]);
  let thread = $state<Conversation>();
  let cursor = $state<string | null>(null);
  let initializing = $state(true);
  let opened = false;
  let busy = $state(false);
  let moreBusy = $state(false);
  let searchFailure = $state<'refresh' | 'more' | 'error'>();
  const pausedSearch = $derived(searchFailure === 'error' ? undefined : searchFailure);
  let mutating = $state(false);
  let searchText = $state('');
  let query = $state('');
  let status = $state('');
  let error = $state.raw<{ message: string; fromCheck?: 'timeout' | 'other' }>();
  let checkAlertRevision = $state(0);
  let updateErrors = $state<string[]>([]);
  let selected = $state<string[]>([]);
  let newLabel = $state('');
  let labelError = $state('');
  let labelSaving = $state(false);
  const labelAction = mailAction();
  const savingToDrive = new Set<string>();
  // The key each attachment's next save sends, once this page saw an earlier save of it answered.
  const driveKeys = new Map<string, string>();
  const truncatedQuotes = createTruncatedQuoteTracker();
  let identities = $state<Identity[]>([]);
  let drafts = $state<Draft[]>([]);
  let recentSends = $state.raw<MailSend[]>([]);
  let sendsFailed = $state(false);
  const sendActivity = $derived(recentSends.filter(send => sendStatusLabel[send.state]));
  const isInFlight = (state: MailSend['state'] | undefined) => state === 'pending' || state === 'sending' || state === 'delayed';
  type UndoEntry = { id: string; subject: string; deadline: number; key: string; undoing: boolean };
  let queued = $state<UndoEntry[]>([]);
  let undoFeedback = $state('');
  let undoPopover = $state<HTMLElement>();
  const sendTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let settings = $state<Settings>();
  let settingsError = $state<string>();
  let admin = $state(false);
  let draft = $state.raw<ComposeDraft>();
  let restoredEdits = $state.raw<DraftEdits>();
  type RetainedDraft = { userId: string; workspaceId: string; mailboxId: string; edits: DraftEdits };
  let retainedDraft: RetainedDraft | undefined;
  let heldMailbox: { userId: string; workspaceId: string; mailboxId: string; scope: number; navigation: number; errors: string[] } | undefined;
  type HeldSearch = { query: string; pages: number; id: string; button: HTMLButtonElement };
  let heldSearch: HeldSearch | undefined;
  type PendingChange = { scope: number; folder: ThreadChange['folder']; saved: boolean; ended: Promise<SavedUpdate | undefined>; newerMoves: Map<string, PendingChange>; suppressNotice?: boolean };
  const pendingChanges = new Set<PendingChange>();
  let latestMove: PendingChange | undefined;
  let composer = $state.raw<{ snapshotEdits(): DraftEdits }>();
  let openingCompose = false;
  let openingSettings: AbortController | undefined;
  let labelDialog: HTMLDialogElement;
  let headingHost: HTMLElement;
  let lastOpen: HTMLButtonElement | undefined;
  let navigation = 0;
  let focusChanges = 0;
  let request = 0;
  let access = 0;
  let threadRequest = 0;
  const starUnconfirmed = 'The star change could not be confirmed. Check the star before you try again.';
  const conversationMoved = 'A conversation moved before your action finished, so nothing was changed. Check it and try again.';
  const conversationPartlyInTrash = 'Nothing was moved because a conversation has messages in Trash. Restore it from Trash first, then try again.';
  const conversationChanged = 'This conversation changed before your action finished. Check it and try again.';
  let latestOpen: { id: string; button: HTMLButtonElement; ticket: number; waiting?: boolean } | undefined;
  let discardedTicket: number | undefined;
  type SavedUpdate = { scope: number; ids: string[]; change: string };
  let listMayMissChange = false;
  // Notices for changes that Mail cancelled before it sent them, so no list can miss them.
  const cancelledNotices = new Set<string>();
  let pendingRead: Promise<void> | undefined;
  let newestRefresh: Promise<void> | undefined;
  let threadRefresh = 0;
  let loadedPages = 1;
  let listState: string | undefined;
  let checkingForChanges = false;
  let recoveringAccess = $state(false);
  let recoveryQueued = false;
  const refreshingSearch = $derived(view === 'search' && busy);
  const canUseMail = $derived(!!session?.mailbox && !initializing);
  const staffInbox = $derived(session?.features.staffInbox === true);
  const availableLinks = $derived(staffInbox ? links.filter(({ key }) => key === 'inbox' || key === 'starred' || key === 'all') : links);
  const canAdmin = $derived(session?.workspace.role === 'admin');
  const heading = $derived(view === 'label' ? labels.find((label) => label.id === labelId)?.name ?? 'Label' : view === 'search' ? 'Search results' : links.find((item) => item.key === view)?.text ?? 'Inbox');
  const shortDate = new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric' });
  const sendDate = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' });
  const initials = (name: string) => name.split(' ').slice(0, 2).map((word) => word[0]).join('');
  const account = $derived(session ? { name: session.user.name, email: session.mailbox?.primaryAddress ?? '' } : undefined);
  const apps = [{ id: 'mail', label: 'Mail', href: '#mail', icon: 'mail' }] as const;

  function currentFilter(): ThreadQuery {
    if (view === 'label') return { view: 'all', labelId };
    if (view === 'search') return { view: 'all', q: query, tz: Intl.DateTimeFormat().resolvedOptions().timeZone };
    return { view: view === 'drafts' ? 'inbox' : view };
  }
  const errorMessage = (cause: unknown) => cause instanceof Error ? cause.message : 'This action did not complete.';
  function showError(cause: unknown) { error = { message: errorMessage(cause) }; }
  function clearErrors() { error = undefined; updateErrors = []; }
  const composeApi = {
    ...api,
    async sendDraft(...args: Parameters<typeof api.sendDraft>) {
      // The acknowledgement retires only the timeout visible when this attempt started.
      const timeout = error?.fromCheck === 'timeout' ? error : undefined;
      const send = await api.sendDraft(...args);
      if (timeout && error === timeout) error = undefined;
      return send;
    },
  };
  function showUpdateError(message: string) {
    cancelledNotices.delete(message);
    if (!updateErrors.includes(message)) updateErrors.push(message);
  }
  function showCancelled(message: string) {
    if (!updateErrors.includes(message)) {
      cancelledNotices.add(message);
      updateErrors.push(message);
    }
  }
  function reportUpdate(change: PendingChange, message: string, cancelled = false) {
    if (change.suppressNotice) return;
    if (change.scope === access) (cancelled ? showCancelled : showUpdateError)(message);
    else if (heldMailbox?.navigation === navigation && change.scope === heldMailbox.scope && !heldMailbox.errors.includes(message)) {
      if (cancelled) cancelledNotices.add(message); else cancelledNotices.delete(message);
      heldMailbox.errors.push(message);
    }
  }
  function matchingMailbox<T extends { userId: string; workspaceId: string; mailboxId: string }>(saved: T | undefined, current: Session | undefined): T | undefined {
    return saved && current && current.user.id === saved.userId && current.workspace.id === saved.workspaceId &&
      current.mailbox?.id === saved.mailboxId ? saved : undefined;
  }
  function matchingDraft(current: Session | undefined) { return matchingMailbox(retainedDraft, current); }
  function changesInScope() { return [...pendingChanges].filter(({ scope }) => scope === access); }
  function clickToHold(): HeldSearch | undefined {
    if (view !== 'search' || settings || admin || !session?.mailbox || !latestOpen || thread?.thread.id === latestOpen.id) return;
    if (!latestOpen.waiting && !listMayMissChange && !updateErrors.length && !changesInScope().length) return;
    return { query, pages: loadedPages, id: latestOpen.id, button: latestOpen.button };
  }
  function forgetRetainedDraft() { retainedDraft = undefined; }
  async function restoreRetainedDraft() {
    if (matchingDraft(session)) await compose();
  }
  function applySession(next: PageSession | undefined): boolean {
    if (next && !matchingDraft(next)) forgetRetainedDraft();
    truncatedQuotes.sync(next);
    const changed = session?.user.id !== next?.user.id || session?.workspace.id !== next?.workspace.id ||
      session?.mailbox?.id !== next?.mailbox?.id;
    if (changed || (session?.features.m3 && !next?.features.m3)) clearSendActivity();
    if (changed) {
      access++; request++; threadRequest++; latestOpen = undefined;
      searchFailure = undefined;
      abandonSettingsRead();
      thread = undefined; draft = undefined; restoredEdits = undefined; settings = undefined; admin = false;
      rows = []; drafts = []; selected = []; labels = []; identities = []; views = undefined;
      cursor = null; loadedPages = 1; listState = undefined; listMayMissChange = false; lastOpen = undefined;
      view = 'inbox'; labelId = undefined; searchText = ''; query = '';
      if (session) navOpen = false;
      busy = false; moreBusy = false; mutating = false; openingCompose = false; labelSaving = false;
      clearErrors(); status = ''; newLabel = ''; labelError = '';
      labelAction.clear(); savingToDrive.clear(); driveKeys.clear(); labelDialog?.close();
    }
    // An update can outlive a mailbox check even when there is no search click to restore.
    const restored = matchingMailbox(heldMailbox, next);
    heldMailbox = undefined;
    if (restored) {
      const navigated = restored.navigation !== navigation;
      for (const change of pendingChanges) if (change.scope === restored.scope) {
        change.scope = access;
        if (navigated) change.suppressNotice = true;
      }
      if (!navigated) updateErrors = restored.errors;
    }
    const held = restored && heldSearch;
    heldSearch = undefined;
    if (held) {
      view = 'search'; query = searchText = held.query; loadedPages = held.pages;
      latestOpen = { id: held.id, button: held.button, ticket: threadRequest, waiting: true };
    }
    session = next;
    if (next?.workspace.role !== 'admin') admin = false;
    return changed;
  }
  // A list request can expire while its session read is pending. Only a
  // newer access scope can supersede the identity returned by that read.
  async function checkMailbox() {
    const scope = access;
    const next = await api.getSession();
    if (scope !== access) return;
    if (!applySession(next)) return next;
    if (next.mailbox) {
      await refresh();
      await restoreRetainedDraft();
    }
  }
  async function recoverSession(queue = false) {
    if (recoveringAccess) {
      if (queue) recoveryQueued = true;
      return;
    }
    recoveringAccess = true;
    try {
      do {
        recoveryQueued = false;
        try {
          const next = await checkMailbox();
          if (next) reconcileSearch(next.state);
        } catch {}
      } while (mounted && recoveryQueued && session?.mailboxUnconfirmed);
    } finally {
      recoveryQueued = false;
      recoveringAccess = false;
    }
  }
  async function retryMailbox() {
    if (recoveringAccess) return;
    error = undefined;
    await recoverSession();
    await tick();
    if (mounted && document.activeElement === document.body) await focusHeading();
  }
  function hasContent({ from, ...rest }: DraftEdits) {
    return from !== draft?.from || Object.values({ ...rest, lostSave: undefined, replacement: undefined, lostSend: undefined }).some((value) => value?.length);
  }
  // A second refusal can arrive after the first has closed Compose. The edits
  // kept by the first must outlive it.
  function unsavedDraft(): RetainedDraft | undefined {
    const edits = draft && composer?.snapshotEdits();
    if (!session?.mailbox || !edits || !hasContent(edits)) return retainedDraft;
    return { userId: session.user.id, workspaceId: session.workspace.id, mailboxId: session.mailbox.id, edits };
  }
  function hideUnconfirmedMailbox(queue = false) {
    if (!session?.mailbox) return;
    const unsaved = unsavedDraft();
    const held = clickToHold();
    const mailbox = { userId: session.user.id, workspaceId: session.workspace.id, mailboxId: session.mailbox.id,
      scope: access, navigation, errors: [...updateErrors] };
    applySession({ ...session, mailbox: undefined, mailboxUnconfirmed: true });
    heldMailbox = mailbox;
    heldSearch = held;
    // applySession forgot them because the unconfirmed session has no
    // mailbox. The next session read decides whether they come back.
    retainedDraft = unsaved;
    void recoverSession(queue);
  }
  function handleProblem(failure: MailApiError, operation: Operation) {
    if (operation === 'getSession' && isMailApiError(failure, 'unauthenticated')) {
      retainedDraft = unsavedDraft();
      applySession(undefined);
      return;
    }
    if (isMailApiError(failure, 'forbidden') && ROUTES[operation].access === 'member') {
      if (operation === 'getSession') {
        forgetRetainedDraft();
        applySession(undefined);
      } else if (session?.mailbox) {
        hideUnconfirmedMailbox();
        // A held search click needs its update error when the mailbox returns.
        if (operation === 'updateThreads' && !heldSearch) quietUpdateRefusals.add(failure);
      }
      return;
    }
    if (operation !== 'getSession' && (failure.status === 401 || failure.status === 403)) void recoverSession();
  }
  // The newer check may still have found the old mailbox, or already have
  // confirmed this one. Keep the mail and any newer click until a fresh read
  // decides. If that read fails, hide the mailbox until a read confirms it.
  async function recheckMailbox(failure: MailApiError, operation: Operation) {
    if (failure.status !== 401 && failure.status !== 403) return;
    const scope = access;
    try { await checkMailbox(); }
    catch {
      if (scope !== access) return;
      if (session?.mailbox) hideUnconfirmedMailbox(true);
      else handleProblem(failure, operation);
    }
  }
  function clearSearchResults() {
    if (!thread) threadRequest++;
    rows = []; selected = []; cursor = null; listState = undefined;
  }
  function invalidateSearchPages(keepPages = false) {
    request++;
    clearSearchResults();
    if (!keepPages) loadedPages = 1;
    busy = false; moreBusy = false;
    if (pausedSearch) searchFailure = 'refresh';
  }
  // These reads run concurrently. Their opaque revisions must agree regardless
  // of which response arrives first.
  const searchChanged = Symbol();
  function searchRead(ticket: number, revision?: string) {
    return function check<T extends { state: string }>(result: T) {
      if (ticket === request && view === 'search') {
        if (listState !== undefined && listState !== result.state) clearSearchResults();
        revision ??= result.state;
        if (revision !== result.state) throw searchChanged;
      }
      return result;
    };
  }
  async function sameMailbox(ticket: number, check: ReturnType<typeof searchRead>) {
    const next = await checkMailbox();
    if (!next || ticket !== request || (!busy && !moreBusy)) return false;
    check(next);
    return true;
  }
  async function threadPage(filter: ThreadQuery, ticket: number, check: ReturnType<typeof searchRead>) {
    // Recovery can stall. Bound both the retries and the time spent waiting for them.
    let remainingSeconds = 4;
    for (;;) {
      // A cursor or revision cannot identify a mailbox. Check before sending
      // the query, then again before publishing the completed list.
      if (filter.q && !await sameMailbox(ticket, check)) throw searchChanged;
      try {
        return check(await api.listThreads(filter));
      } catch (cause) {
        if (!filter.q || !isMailApiError(cause, 'mailbox_restoring') || request !== ticket) throw cause;
        const seconds = Math.max(1, cause.problem.retryAfterSeconds ?? 1);
        if (!Number.isFinite(seconds) || seconds > remainingSeconds) throw cause;
        remainingSeconds -= seconds;
        await new Promise(resolve => setTimeout(resolve, seconds * 1000));
        if (request !== ticket || (!busy && !moreBusy)) throw cause;
      }
    }
  }
  function listFailed(cause: unknown, page: 'refresh' | 'more', owner: number, rebuilding = false, preserveWarning = false) {
    if (view === 'search') {
      // A failed refresh can still have outstanding reads. Retire the entire
      // attempt before exposing any actions or starting one fresh read.
      if (page === 'refresh' || cause === searchChanged) invalidateSearchPages(latestOpen?.waiting);
      if (cause === searchChanged) {
        searchFailure = 'refresh';
        if (!rebuilding) return refresh(false, 'rebuild', owner, preserveWarning);
        return;
      }
      if (isMailApiError(cause, 'mailbox_restoring')) {
        searchFailure = page;
        return;
      }
      searchFailure ??= 'error';
    }
    if (owner === navigation) showError(cause);
  }
  async function refresh(preservePages = false, mode: 'auto' | 'manual' | 'rebuild' = 'auto', owner = navigation, preserveWarning = false): Promise<void> {
    if (!session?.mailbox || (pausedSearch && mode === 'auto')) return;
    const ticket = ++request;
    if (mode === 'manual' && !latestOpen?.waiting) clearErrors();
    if (view === 'search' && owner === navigation && !preserveWarning) error = undefined;
    busy = true;
    moreBusy = false;
    const isDrafts = view === 'drafts';
    const pageCount = preservePages || latestOpen?.waiting ? loadedPages : 1;
    const filter = currentFilter();
    const check = searchRead(ticket);
    async function readPages<T extends { id: string }>(read: (cursor?: string) => Promise<MailboxPage<T>>) {
      let next = await read();
      const firstState = next.state;
      let pages = 1;
      while (ticket === request && pages < pageCount && next.nextCursor) {
        const page = await read(next.nextCursor);
        next = { ...page, items: appendUnique(next.items, page.items) };
        pages++;
      }
      return { next, pages, firstState };
    }
    try {
      const [threadResult, draftResult, nextLabels, nextViews] = await Promise.all([
        isDrafts ? undefined : readPages((cursor) => threadPage({ ...filter, cursor }, ticket, check)),
        isDrafts ? readPages((cursor) => api.listDrafts({ cursor })) : undefined,
        api.listLabels().then(result => check(result)), api.listViews().then(result => check(result)),
        view === 'sent' && session.features.m3 ? refreshSends(ticket) : undefined,
      ]);
      if (ticket !== request || (filter.q && !await sameMailbox(ticket, check))) return;
      searchFailure = undefined;
      const result = threadResult ?? draftResult;
      loadedPages = result?.pages ?? 1;
      listState = result?.firstState;
      listMayMissChange = false;
      rows = threadResult?.next.items ?? [];
      drafts = draftResult?.next.items ?? [];
      const visible = new Set(rows.map((row) => row.id));
      selected = selected.filter((id) => visible.has(id));
      labels = nextLabels.items;
      views = nextViews;
      cursor = result?.next.nextCursor ?? null;
      const target = latestOpen;
      if (target?.waiting) {
        latestOpen = undefined;
        if (rows.some(row => row.id === target.id)) void open(target.id, target.button);
      }
    } catch (cause) { if (ticket === request) return listFailed(cause, 'refresh', owner, mode === 'rebuild', preserveWarning); }
    finally { if (ticket === request) busy = false; }
  }
  async function refreshSends(ticket: number) {
    try {
      const next = await api.listSends({});
      if (ticket !== request || !session?.features.m3) return;
      recentSends = next.items;
      sendsFailed = false;
      const released = new Set(next.items.filter(send => send.state !== 'pending').map(send => send.id));
      for (const item of queued) {
        if (!item.undoing && released.has(item.id)) removeUndo(item.id);
      }
    } catch {
      if (ticket === request && session?.features.m3) sendsFailed = true;
    }
  }
  function appendUnique<T extends { id: string }>(current: T[], more: T[]): T[] {
    return [...new Map([...current, ...more].map((item) => [item.id, item])).values()];
  }
  async function loadMore(event: MouseEvent & { currentTarget: HTMLButtonElement }) {
    if (!cursor || busy || moreBusy) return;
    const ticket = ++request;
    const owner = navigation;
    const button = event.currentTarget;
    const hadFocus = document.activeElement === button;
    const isDrafts = view === 'drafts';
    const existingIds = new Set((isDrafts ? drafts : rows).map(({ id }) => id));
    let focusId: string | undefined;
    moreBusy = true; clearErrors();
    try {
      if (isDrafts) {
        const next = await api.listDrafts({ cursor });
        if (ticket !== request) return;
        const added = next.items.find((item) => !existingIds.has(item.id));
        if (added) focusId = `draft-${added.id}`;
        drafts = appendUnique(drafts, next.items); cursor = next.nextCursor;
      } else {
        const check = searchRead(ticket, listState);
        const filter = { ...currentFilter(), cursor };
        const next = await threadPage(filter, ticket, check);
        if (ticket !== request || (filter.q && !await sameMailbox(ticket, check))) return;
        searchFailure = undefined;
        const added = next.items.find((item) => !existingIds.has(item.id));
        if (added) focusId = `open-${added.id}`;
        rows = appendUnique(rows, next.items); cursor = next.nextCursor;
      }
      loadedPages++;
      if (!cursor && hadFocus) {
        await tick();
        if (ticket !== request || thread || settings || admin) return;
        if (document.activeElement === document.body || document.activeElement === button) {
          const target = (focusId && document.getElementById(focusId)) || headingHost.querySelector<HTMLElement>('[data-paged-list]');
          (target || headingHost).focus();
        }
      }
    } catch (cause) { if (ticket === request) return listFailed(cause, 'more', owner); }
    finally { if (ticket === request) moreBusy = false; }
  }
  async function initialize() {
    initializing = true; clearErrors();
    const scope = access;
    try {
      const next = await api.getSession();
      if (scope !== access) return;
      applySession(next);
      await refresh();
      syncHash();
    } catch (cause) {
      // Only loading the page can lead to the sign-in page. The first load never reloads itself, so this cannot loop.
      if (opened && !retainedDraft && isMailApiError(cause, 'unauthenticated')) location.reload();
      showError(cause);
    } finally { initializing = false; opened = true; }
    await restoreRetainedDraft();
  }
  function reconcileSearch(state: string) {
    if (view !== 'search' || listState === undefined || state === listState) return;
    if (pausedSearch) invalidateSearchPages();
    else {
      clearSearchResults();
      return refresh(true);
    }
  }
  async function checkForChanges(announceRepeat = false) {
    if (initializing || busy || moreBusy || mutating || checkingForChanges) return;
    checkingForChanges = true;
    const scope = access;
    const ticket = request;
    const search = view === 'search' ? query : undefined;
    const revision = listState;
    // Load more can extend the same search while session or count reads are
    // outstanding.
    function stillRelevant() {
      return scope === access && (ticket === request || (search !== undefined &&
        view === 'search' && query === search && revision !== undefined && listState === revision));
    }
    try {
      const hadSend = session?.features.m3;
      const next = await checkMailbox();
      if (!next?.mailbox || !stillRelevant()) return;
      const sendEnabled = !hadSend && next.features.m3;
      const latest = view === 'search' && next.state !== listState ? undefined : await api.listViews();
      const state = latest?.state ?? next.state;
      if (!stillRelevant()) return;
      if (error?.fromCheck) error = undefined;
      if (latest && listState === state) views = latest;
      await Promise.all([
        view === 'search' ? reconcileSearch(state) : listState !== state ? refresh(true) : undefined,
        listState === state && (sendsFailed || sendEnabled) && view === 'sent' && next.features.m3 ? refreshSends(ticket) : undefined,
        thread && thread.state !== state ? refreshOpenThread() : undefined,
      ]);
    } catch (cause) {
      // A background check must never replace an operation's warning.
      if (ticket !== request || (error && !error.fromCheck)) return;
      const message = errorMessage(cause);
      if (error?.message === message && announceRepeat) checkAlertRevision++;
      error = { message, fromCheck: cause instanceof MailSessionTimeoutError ? 'timeout' : 'other' };
    } finally { checkingForChanges = false; }
  }
  onMount(() => {
    mounted = true;
    void initialize();
    const followMailLink = (event: MouseEvent) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.defaultPrevented) return;
      if (!(event.target instanceof Element)) return;
      if (event.target.closest('a[href="#mail-settings"]')) {
        // After a shallow navigation, SvelteKit can still compare against the previous hash.
        event.preventDefault();
        if (location.hash !== '#mail-settings') location.hash = '#mail-settings';
        else if (!settings) {
          // A retry at the same hash will not fire hashchange.
          syncHash();
        }
        return;
      }
      if (!event.target.closest('a[href="#mail"]')) return;
      event.preventDefault();
      if ((settings || admin) && location.hash !== '#mail') pushState('#mail', page.state);
      void navigate('inbox');
    };
    document.addEventListener('click', followMailLink, true);
    return () => {
      mounted = false;
      sessionReads.abort();
      abandonSettingsRead();
      clearSendActivity(); forgetRetainedDraft(); truncatedQuotes.clear();
      heldMailbox = undefined; heldSearch = undefined;
      access++; request++; threadRequest++;
      document.removeEventListener('click', followMailLink, true);
    };
  });
  $effect(() => {
    if (!session?.features.m3) return;
    const tracking = view === 'sent' && (sendsFailed || queued.length > 0 || recentSends.some(send => isInFlight(send.state)));
    if (!tracking && !thread?.messages.some(({ send }) => isInFlight(send?.state))) return;
    const timer = setInterval(() => {
      if (!document.hidden) void checkForChanges();
    }, 5_000);
    return () => clearInterval(timer);
  });
  $effect(() => { undoPopover?.showPopover?.(); });

  function finishSettingsRead() {
    openingSettings?.abort();
    openingSettings = undefined;
  }
  function abandonSettingsRead() {
    finishSettingsRead();
    settingsError = undefined;
  }
  function leavePendingSettings() {
    abandonSettingsRead();
    // Replace the fragment even before hashchange starts the read, and keep the router's hash in sync.
    if (location.hash === '#mail-settings') location.replace('#mail');
  }
  async function openSettings() {
    if (staffInbox || openingSettings) return;
    settingsError = undefined;
    const attempt = openingSettings = new AbortController();
    try {
      const [value, available] = await Promise.all([api.getSettings(attempt.signal), api.listIdentities(attempt.signal)]);
      if (openingSettings !== attempt || location.hash !== '#mail-settings') return;
      settings = value; identities = available.items;
      navOpen = false;
      admin = false;
      await focusHeading();
    } catch (cause) { if (openingSettings === attempt && location.hash === '#mail-settings') settingsError = errorMessage(cause); }
    finally { if (openingSettings === attempt) finishSettingsRead(); }
  }
  function enterMailPanel() {
    // Keep the list for Back to mail, but retire its focus and warning ownership.
    navigation++;
    if (latestOpen?.waiting) latestOpen = undefined;
  }
  function syncHash() {
    if (location.hash === '#mail-settings' && session?.mailbox) {
      enterMailPanel();
      if (!settings) void openSettings();
      return;
    }
    abandonSettingsRead();
    if (location.hash === '#mail-admin' && canAdmin) {
      enterMailPanel();
      settings = undefined; admin = true; navOpen = false; heldSearch = undefined; clearErrors(); void focusHeading();
    } else if (settings || admin) {
      settings = undefined; admin = false; void focusHeading();
    }
  }
  function openAdmin() {
    if (location.hash === '#mail-admin') syncHash();
    else location.hash = '#mail-admin';
  }
  function returnToMail() {
    abandonSettingsRead();
    settings = undefined; admin = false;
    replaceState('#mail', page.state);
    void focusHeading();
  }
  // An administrator can create their own mailbox here. The session was read before it existed.
  async function mailboxCreated({ id, primaryAddress, ownerUserId }: AdminMailbox) {
    if (!session || session.mailbox || session.user.id !== ownerUserId) return;
    // A changed mailbox closes Mail admin, so set the known one before the session is read again.
    session = { ...session, mailbox: { id, primaryAddress }, mailboxUnconfirmed: undefined };
    const scope = access;
    // A failed check must not leave an inbox that never loaded. The refresh shows its own error.
    await checkMailbox().catch(() => undefined);
    if (scope === access) await refresh();
  }
  async function compose(event?: { mode: ComposeMode; message: QuotableMessage }, draftId?: string) {
    if (openingCompose || draft || !canUseMail || staffInbox) return;
    clearErrors(); undoFeedback = ''; navOpen = false;
    openingCompose = true;
    const scope = access;
    try {
      const available = await api.listIdentities();
      if (scope !== access) return;
      identities = available.items;
      let saved = !event && !draftId ? matchingDraft(session) : undefined;
      const reference = saved && 'id' in saved.edits ? saved.edits : undefined;
      if (saved && reference?.lostSend) {
        // A missing draft may mean that the send went through. Compose repeats that send instead of starting a new one.
        restoredEdits = draft = reference;
        forgetRetainedDraft();
        return;
      }
      const existingId = draftId ?? reference?.id;
      if (existingId) {
        let existing: Draft | undefined;
        try { existing = await api.getDraft(existingId); }
        catch (cause) {
          if (!saved || !reference || !isMailApiError(cause) || cause.status !== 404) throw cause;
          if (scope !== access || retainedDraft !== saved) return;
          const { id: _id, revision: _revision, updatedAt: _updatedAt, ...edits } = reference;
          saved = { ...saved, edits };
          retainedDraft = saved;
        }
        if (scope !== access || (saved && retainedDraft !== saved)) return;
        if (existing) {
          restoredEdits = saved?.edits;
          if (saved) forgetRetainedDraft();
          draft = existing;
          return;
        }
      }
      const preferences = await api.getSettings();
      if (scope !== access || (saved && retainedDraft !== saved)) return;
      if (saved) {
        const current = await checkMailbox();
        if (!current || retainedDraft !== saved) return;
        reconcileSearch(current.state);
      }
      const composed = composeDraft(event, identities, preferences, (date) => shortDate.format(date));
      restoredEdits = saved?.edits;
      if (saved) forgetRetainedDraft();
      if (composed.quotedTextTruncated) {
        truncatedQuotes.remember(session, composed.sourceMessageId);
        draft = composed.preview;
      } else {
        draft = composed.full;
      }
    } catch (cause) { if (scope === access) showError(cause); }
    finally { if (scope === access) openingCompose = false; }
  }
  function clearSendActivity() {
    for (const timer of sendTimers.values()) clearTimeout(timer);
    sendTimers.clear();
    queued = []; recentSends = []; sendsFailed = false; undoFeedback = '';
  }
  function sent(send: MailSend, subject: string, keyboard: boolean) {
    status = ''; undoFeedback = '';
    if (!session?.features.m3 || send.state !== 'pending' || send.undoRemainingMs <= 0) {
      status = send.state === 'sent' ? 'Message sent.' : sendStatusLabel[send.state] ?? 'Send undone.';
      void refreshOpenThread();
      return;
    }
    if (queued.some(item => item.id === send.id)) return;
    queued.unshift({ id: send.id, subject, deadline: performance.now() + send.undoRemainingMs, key: crypto.randomUUID(), undoing: false });
    sendTimers.set(send.id, setTimeout(() => {
      const item = queued.find(item => item.id === send.id);
      if (item && !item.undoing) removeUndo(item.id);
      void refreshOpenThread();
      if (view === 'sent' && session?.features.m3) void refresh(true);
    }, send.undoRemainingMs));
    if (keyboard) void tick().then(() => document.getElementById(`undo-${send.id}`)?.focus());
  }
  function removeUndo(id: string) {
    const button = document.getElementById(`undo-${id}`);
    const hadFocus = button === document.activeElement;
    clearTimeout(sendTimers.get(id));
    sendTimers.delete(id);
    queued = queued.filter(item => item.id !== id);
    if (hadFocus) {
      const fallback = draft ? document.querySelector<HTMLElement>('.compose input[inputmode="email"]')
        : document.querySelector<HTMLElement>('.compose-trigger');
      const next = queued[0];
      (next && document.getElementById(`undo-${next.id}`) || fallback)?.focus();
    }
  }
  async function undo(item: UndoEntry) {
    if (item.undoing) return;
    if (performance.now() >= item.deadline) {
      removeUndo(item.id);
      undoFeedback = 'The undo window has ended.';
      return;
    }
    const scope = access;
    item.undoing = true;
    undoFeedback = '';
    try {
      const restored = await api.undoSend(item.id, { idempotencyKey: item.key });
      if (scope !== access) return;
      removeUndo(item.id);
      if (draft || openingCompose) undoFeedback = 'Send undone. Saved to Drafts.';
      else { restoredEdits = undefined; draft = restored; }
      void refresh(true);
    } catch (cause) {
      if (scope !== access) return;
      if (isMailApiError(cause, 'send_not_pending')) {
        removeUndo(item.id);
        undoFeedback = 'The undo window has ended.';
        void refreshOpenThread();
        if (view === 'sent') void refresh(true);
      } else {
        if (performance.now() >= item.deadline) removeUndo(item.id);
        undoFeedback = 'Undo could not be confirmed. Check Drafts or try again while Undo send is available.';
      }
    } finally { item.undoing = false; }
  }
  async function readThread(id: string, ticket: number) {
    if (view === 'search' && (!await checkMailbox() || ticket !== threadRequest)) return;
    const latest = await api.getThread(id);
    if (ticket !== threadRequest) return;
    if (view === 'search' && !await checkMailbox()) return;
    truncatedQuotes.observe(session, latest.messages);
    return latest;
  }
  function refreshOpenThread() {
    newestRefresh = readOpenThread();
    return newestRefresh;
  }
  async function readOpenThread(): Promise<void> {
    const id = thread?.thread.id;
    if (!id) return;
    const ticket = threadRequest;
    const refreshTicket = ++threadRefresh;
    try {
      const latest = await readThread(id, ticket);
      if (ticket === threadRequest && refreshTicket !== threadRefresh) return newestRefresh;
      if (latest && ticket === threadRequest && thread?.thread.id === id) {
        thread = latest;
        reconcileSearch(latest.state);
        await closeDiscarded();
      }
    } catch (cause) {
      if (ticket !== threadRequest) return;
      if (refreshTicket !== threadRefresh) return newestRefresh;
      if (isMailApiError(cause, 'not_found')) await closeThread();
      else showError(cause);
    }
  }
  async function focusHeading(ticket = navigation, origin?: { element: Element | null; changes: number }) {
    await tick();
    if (!mounted || ticket !== navigation) return;
    if (origin && (origin.changes !== focusChanges || origin.element !== document.activeElement)) return;
    headingHost.querySelector<HTMLElement>('[data-view-heading]')?.focus();
  }
  function toggleNav() {
    if (matchMedia('(max-width: 720px)').matches) navOpen = !navOpen;
    else navCollapsed = !navCollapsed;
  }
  async function navigate(next: UiView, id?: string) {
    abandonSettingsRead();
    // A search can retry several list requests under one navigation ticket.
    const ticket = ++navigation;
    // Returning to the original control counts as a focus change too.
    const origin = next === 'search' ? { element: document.activeElement, changes: focusChanges } : undefined;
    if (location.hash === '#mail-settings' || location.hash === '#mail-admin') replaceState('#mail', page.state);
    threadRequest++; latestOpen = undefined; heldSearch = undefined;
    navOpen = false; settings = undefined; admin = false; view = next; labelId = id; thread = undefined; lastOpen = undefined; clearErrors(); selected = [];
    rows = []; drafts = []; cursor = null; loadedPages = 1; listState = undefined; searchFailure = undefined;
    recentSends = []; sendsFailed = false;
    await refresh(); await focusHeading(ticket, origin);
  }
  function submitSearch(event: SubmitEvent) {
    event.preventDefault(); query = searchText.trim(); void navigate(query ? 'search' : 'inbox');
  }
  function addSearchFilter(filter: string) {
    searchText = [searchText.trim(), filter].filter(Boolean).join(' ');
    if (!filter.endsWith(':')) { query = searchText; void navigate('search'); }
    else document.getElementById('mail-search')?.focus();
  }
  function sameContents(a: Conversation, b: Conversation) {
    const contents = ({ thread, messages }: Conversation) => JSON.stringify([thread.id, thread.folders, messages.map(({ id }) => id)]);
    return contents(a) === contents(b);
  }
  async function updateThreads(ids: string[], set: ThreadChange, conversation?: Conversation, recheck = true): Promise<{ state: string; checkedState?: string } | undefined> {
    let checkedState: string | undefined;
    // Opening a result can replace the rows before the mailbox check ends.
    const seen = conversation ? [conversation.thread] : rows;
    if (view === 'search') {
      const scope = access;
      const search = query;
      const listTicket = request;
      const ticket = threadRequest;
      const next = await checkMailbox();
      if (!next || scope !== access) return;
      checkedState = next.state;
      if (conversation) {
        if (ticket !== threadRequest) return;
        if (next.state !== conversation.state) {
          reconcileSearch(next.state);
          await refreshOpenThread();
          if (!recheck || !thread || ticket !== threadRequest || thread.state === conversation.state || !sameContents(thread, conversation)) return;
          return updateThreads(ids, set, thread, false);
        }
      } else {
        const superseded = listTicket !== request || ticket !== threadRequest;
        // ifFolders makes the server refuse an Archive if a conversation moved.
        const archivesSameSearch = set.folder === 'archive' && view === 'search' && query === search;
        if (superseded && set.starred === undefined && !archivesSameSearch) return;
        if (!superseded && next.state !== listState) {
          reconcileSearch(next.state);
          return;
        }
      }
    }
    const ifFolders = set.folder && set.folder !== 'trash'
      // The server refuses to move messages out of Trash when Trash is not listed. Report spam restores nothing, and a move
      // from the Trash view restores on purpose, so both list Trash.
      ? Object.fromEntries(seen.filter(({ id }) => ids.includes(id)).map(({ id, folders }) => [id, folders.filter(folder => folder !== 'trash' || set.folder === 'spam' || view === 'trash')])) : undefined;
    return { ...await api.updateThreads({ ids, set, ifFolders }), checkedState };
  }
  async function open(id: string, button: HTMLButtonElement, revision?: string) {
    const ticket = ++threadRequest;
    lastOpen = button; error = undefined;
    const target: NonNullable<typeof latestOpen> = latestOpen = { id, button, ticket };
    try {
      const latest = await readThread(id, ticket);
      if (!latest || ticket !== threadRequest) return;
      if (view === 'search' && latest.state !== (revision ?? listState)) {
        for (let changes = changesInScope(); changes.length; changes = changesInScope()) {
          await Promise.all(changes.map(({ ended }) => ended));
          if (ticket !== threadRequest) return;
        }
        if (listMayMissChange) {
          invalidateSearchPages(true);
          return finishNewerOpen(target);
        }
        invalidateSearchPages();
        return refresh();
      }
      if (isDiscarded(latest)) {
        if (revision) return;
        if (view !== 'search') {
          error = { message: `This conversation was moved to ${latest.thread.folders.includes('trash') ? 'Trash' : 'Spam'}. Open it there to change it.` };
          await refresh(true);
          await tick();
          if (ticket === threadRequest && document.activeElement === document.body) await focusHeading();
          return;
        }
      }
      thread = latest;
      if (document.activeElement === button || document.activeElement === document.body) await focusHeading();
      if (ticket === threadRequest) await markRead();
    } catch (cause) {
      if (ticket !== threadRequest) return;
      if (thread?.thread.id !== id) {
        const expectedState = revision ?? listState;
        const listStale = expectedState !== undefined && session !== undefined && session.state !== expectedState;
        if (view === 'search' && (listMayMissChange || updateErrors.some(message => !cancelledNotices.has(message)) || changesInScope().length || listStale)) {
          invalidateSearchPages(true);
          searchFailure ??= 'error';
          target.ticket = threadRequest; target.waiting = true;
        } else latestOpen = undefined;
      }
      showError(cause);
    }
  }
  function markRead() {
    const read = markConversationRead();
    pendingRead = read.catch(() => {});
    return read;
  }
  async function markConversationRead() {
    const conversation = thread;
    if (!conversation?.thread.unread) return;
    const { id } = conversation.thread;
    const ticket = threadRequest;
    const listTicket = request;
    const scope = access;
    const changed = await updateThreads([id], { unread: false }, conversation);
    if (!changed || scope !== access) return;
    if (ticket === threadRequest && thread?.thread.id === id) {
      thread = { ...thread, state: changed.state, thread: { ...thread.thread, unread: false } };
    }
    reconcileSearch(changed.state);
    if (listTicket !== request) return;
    rows = rows.map((row) => row.id === id ? { ...row, unread: false } : row);
    if (view === 'search') void refresh(true);
    else void refreshViewCounts(listTicket);
  }
  async function finishNewerOpen(target: NonNullable<typeof latestOpen>, revision?: string, sameResults = false) {
    const scope = access;
    target.waiting = thread?.thread.id !== target.id;
    await refresh(true);
    if (scope !== access || latestOpen !== target) return;
    if (thread?.thread.id !== target.id) {
      if (searchFailure && sameResults) void open(target.id, target.button, revision);
      return;
    }
    await refreshOpenThread();
    void pendingRead?.then(async () => {
      if (scope !== access || latestOpen !== target || thread?.thread.id !== target.id) return;
      try { await markRead(); } catch (cause) { if (scope === access && latestOpen === target) showError(cause); }
    });
  }
  async function refreshViewCounts(ticket: number) {
    try {
      const next = await api.listViews();
      if (ticket !== request) return;
      if (view === 'search' && listState !== next.state) return reconcileSearch(next.state);
      views = next;
    } catch (cause) { if (ticket === request) showError(cause); }
  }
  function isDiscarded({ thread }: Conversation) {
    // Mail opened from Trash or Spam is where the user expects it.
    return thread.folders.every(folder => folder !== view && (folder === 'trash' || folder === 'spam'));
  }
  async function closeDiscarded() {
    if (!thread || !isDiscarded(thread)) return;
    discardedTicket = threadRequest;
    await closeThread();
  }
  async function closeThread() {
    threadRequest++; latestOpen = undefined;
    const id = thread?.thread.id;
    thread = undefined;
    await tick();
    if (lastOpen?.isConnected) lastOpen.focus();
    else if (id && document.getElementById(`open-${id}`)) document.getElementById(`open-${id}`)?.focus();
    else await focusHeading();
  }
  function clearMoved(change: ThreadChange) {
    if (change.folder && status.startsWith('Moved to ')) status = '';
  }
  async function update(ids: string[], change: ThreadChange) {
    if (!ids.length) return;
    const shown = thread;
    const ticket = threadRequest;
    const scope = access;
    const destination = links.find((item) => item.key === change.folder)?.text ?? 'Archive';
    const requested = JSON.stringify(change);
    let satisfied = false;
    function reportClosed() {
      // A second click on the same action waits behind the first. Once that one is saved, nothing was cancelled.
      if (scope !== access || satisfied) return;
      showCancelled(`${change.folder ? `The move to ${destination}` : 'Your change'} was cancelled because that conversation was closed. Open it and try again.`);
    }
    let waited = false;
    while (shown && mutating) {
      waited = true;
      const prior = await changesInScope().at(-1)?.ended;
      if (scope !== access) return;
      if (prior && prior.scope === scope && ids.every(id => prior.ids.includes(id))) {
        satisfied = prior.change === requested;
      }
    }
    if (waited && scope === access && discardedTicket === ticket) { clearMoved(change); showUpdateError(conversationChanged); return; }
    if (waited && ticket !== threadRequest) { reportClosed(); return; }
    if (mutating || (!shown && refreshingSearch)) return;
    if (waited && shown && thread && !sameContents(thread, shown)) { clearMoved(change); showUpdateError(conversationChanged); return; }
    const conversation = view === 'search' ? thread : undefined;
    if (view === 'search' && !conversation) {
      if (listState === undefined || views?.state !== listState) return;
      if (ids.some(id => !rows.some(row => row.id === id))) return;
    }
    if (!waited) clearErrors();
    const maximum = session?.limits.batchThreads;
    if (maximum !== undefined && ids.length > maximum) { showUpdateError(`Select no more than ${maximum} conversations at once.`); return; }
    clearMoved(change);
    const fromTrash = view === 'trash';
    mutating = true;
    let settle: (saved?: SavedUpdate) => void = () => {};
    const ended = new Promise<SavedUpdate | undefined>(resolve => { settle = resolve; });
    let saved: SavedUpdate | undefined;
    const listTicket = request;
    const partlyInTrash = change.folder !== 'spam' && (shown ? [shown.thread] : rows).some(({ id, folders }) => ids.includes(id) && folders.includes('trash'));
    const pending: PendingChange = { scope, folder: change.folder, saved: false, ended, newerMoves: new Map() };
    if (change.folder) {
      // Restored access allows a newer move before this one ends.
      for (const earlier of pendingChanges) for (const id of ids) earlier.newerMoves.set(id, pending);
      latestMove = pending;
    }
    // A move that changed nothing leaves the outcome to a newer one. Any other failed move may still arrive last,
    // which only a saved move to the same folder makes harmless.
    const replaced = (changedNothing: boolean) => ids.every(id => {
      const newer = pending.newerMoves.get(id);
      return newer && (changedNothing || (newer.saved && newer.folder === change.folder));
    });
    const unfinishedRetry = () => ids.map(id => pending.newerMoves.get(id)).find(newer => newer && newer.folder === change.folder && !newer.saved && pendingChanges.has(newer));
    pendingChanges.add(pending);
    try {
      if (waited && shown && !conversation) {
        const latest = await readThread(shown.thread.id, ticket);
        if (!latest || scope !== access || ticket !== threadRequest) { reportClosed(); return; }
        if (!sameContents(latest, shown)) {
          thread = latest;
          showUpdateError(conversationChanged);
          await closeDiscarded();
          return;
        }
      }
      const changed = await updateThreads(ids, change, conversation ?? shown);
      if (!changed) {
        if (conversation && ticket === threadRequest) showUpdateError(conversationChanged);
        else if (change.folder) {
          if (!replaced(true)) reportUpdate(pending, `The move to ${destination} was cancelled. Check your search results and try again.`, true);
        } else if (conversation) reportClosed();
        return;
      }
      pending.saved = true;
      if (pending.scope !== access) return;
      saved = { scope, ids, change: requested };
      const superseded = listTicket !== request || ticket !== threadRequest;
      const movedOpen = change.folder && latestOpen && ids.includes(latestOpen.id);
      const newerOpen = view === 'search' && superseded && !movedOpen && latestOpen?.ticket === threadRequest ? latestOpen : undefined;
      const sameResults = listState !== undefined && (listState === changed.checkedState || listState === changed.state);
      if (view === 'search') {
        if (pausedSearch || (!newerOpen && (change.folder || moreBusy))) invalidateSearchPages();
        else if (changed.state !== listState) clearSearchResults();
      }
      if (change.folder) {
        // A mailbox check lets the user act again before this reply arrives.
        if (scope === access) selected = [];
        if (latestMove === pending) status = `Moved to ${destination}.`;
      }
      if (newerOpen) {
        await finishNewerOpen(newerOpen, changed.state, sameResults);
      } else if (change.folder) {
        // The moved result may have opened while the write was in flight.
        const closeTicket = view === 'search' ? threadRequest : ticket;
        await refresh();
        if (closeTicket === threadRequest && thread && ids.includes(thread.thread.id)) await closeThread();
      } else {
        await Promise.all([refresh(true), thread && ids.includes(thread.thread.id) ? refreshOpenThread() : undefined]);
      }
    } catch (cause) {
      if (isMailApiError(cause) && quietUpdateRefusals.has(cause)) return;
      const moved = isMailApiError(cause, 'revision_mismatch');
      const message = moved ? (partlyInTrash && !fromTrash ? conversationPartlyInTrash : conversationMoved) : change.starred === undefined ? errorMessage(cause) : starUnconfirmed;
      if (pending.scope === access) listMayMissChange ||= change.starred !== undefined || change.folder !== undefined;
      // A retry that is still being sent decides whether this warning matters.
      if (change.folder && !moved) for (let newer = unfinishedRetry(); newer; newer = unfinishedRetry()) await newer.ended;
      if (!change.folder || !replaced(moved)) reportUpdate(pending, message);
      if (pending.scope !== access || !moved) return;
      const newerOpen = view === 'search' && ticket !== threadRequest && latestOpen?.ticket === threadRequest ? latestOpen : undefined;
      if (view === 'search') invalidateSearchPages(!!newerOpen);
      if (newerOpen) return await finishNewerOpen(newerOpen);
      await refresh(true);
      await refreshOpenThread();
    } finally {
      pendingChanges.delete(pending);
      if (scope === access) mutating = false;
      settle(saved);
    }
  }
  async function createLabel(event: SubmitEvent) {
    event.preventDefault();
    if (!canUseMail || labelSaving) return;
    const scope = access;
    labelSaving = true; labelError = '';
    const input = { name: newLabel.trim() };
    try {
      const label = await api.createLabel(input, labelAction.options(input));
      if (scope !== access) return;
      labelAction.clear(); labelDialog.close(); await navigate('label', label.id);
    } catch (cause) { if (scope === access) labelError = cause instanceof Error ? cause.message : 'Could not create the label.'; }
    finally { if (scope === access) labelSaving = false; }
  }
  async function download(messageId: string, file: MessageAttachment) {
    clearErrors();
    const scope = access;
    try {
      const link = await api.getAttachmentUrl(messageId, file.part);
      if (scope !== access) return;
      const url = contentFrameUrl(link.url, data.contentOrigin);
      if (!url || !(Date.parse(link.expiresAt) > Date.now())) throw new Error('The attachment download link is unavailable.');
      // A refused download answers with a page instead of a file. A frame keeps that page from replacing Mail, and
      // loads only then: a file starts a download and never loads.
      const frame = document.createElement('iframe');
      frame.hidden = true; frame.referrerPolicy = 'no-referrer'; frame.src = url;
      frame.onload = () => {
        frame.remove();
        if (scope === access) showError(new Error(`${file.name} could not be downloaded. Try again.`));
      };
      document.body.append(frame);
      setTimeout(() => frame.remove(), Date.parse(link.expiresAt) - Date.now());
    } catch (cause) { if (scope === access) showError(cause); }
  }
  async function saveToDrive(messageId: string, file: MessageAttachment) {
    const ref = `${messageId}:${file.part}`;
    if (!session?.features.drive || savingToDrive.has(ref)) return;
    // A new save replaces the last save's notice, so a failure never shows beside an earlier "already in Drive".
    clearErrors(); status = ''; savingToDrive.add(ref);
    const scope = access;
    // Both keys are ready before the request leaves. Mail may answer with a later save of this attachment, and then the
    // next click follows that save.
    let sent = '', next = '', answered = '';
    const following = async () => !answered || answered === sent ? next : await driveSaveKey(messageId, file.part, answered);
    try {
      sent = driveKeys.get(ref) ?? await driveSaveKey(messageId, file.part);
      next = await driveSaveKey(messageId, file.part, sent);
      if (scope !== access) return;
      let replayed = false;
      const saved = await api.saveAttachmentToDrive(messageId, file.part, {
        idempotencyKey: sent, onAnswer: (value) => { replayed = value.replayed; answered = value.idempotencyKey; } });
      const after = await following();
      if (scope !== access) return;
      driveKeys.set(ref, after);
      status = replayed ? `${saved.name} is already in Drive.` : `Saved ${saved.name} to Drive.`;
    } catch (cause) {
      if (scope !== access) return;
      if (next && isMailApiError(cause) && driveSaveSettled(cause.status)) {
        const after = await following();
        if (scope !== access) return;
        driveKeys.set(ref, after);
      }
      showError(cause);
    }
    finally { if (scope === access) savingToDrive.delete(ref); }
  }
  function toggleSelect(id: string) { selected = selected.includes(id) ? selected.filter((item) => item !== id) : [...selected, id]; }
</script>

<svelte:window onhashchange={syncHash} onfocus={() => checkForChanges(true)} onpagehide={(event) => { forgetRetainedDraft(); truncatedQuotes.clear(event); }} onkeydown={(event) => { if (event.key === 'Escape') navOpen = false; }} />
<svelte:document onfocusincapture={() => { focusChanges++; }} />
<svelte:head><title>Riaklo Mail</title><meta name="description" content="Riaklo Mail inbox" /></svelte:head>
<a class="skip" href="#mail-content" onclick={(event) => { event.preventDefault(); headingHost.focus(); }}>Skip to mail</a>
<TopBar productName="Riaklo Mail" productHref="#mail" productIcon="mail" currentAppId="mail" {apps} {account} accountHref={canUseMail && !staffInbox ? '#mail-settings' : '#mail'} onMenuClick={mounted ? toggleNav : undefined} menuControls="mail-nav" settingsLabel="Mail settings" settingsHref={canUseMail && !staffInbox ? '#mail-settings' : undefined}>
  {#snippet search()}
    <form class="search" role="search" onsubmit={submitSearch}>
      <Search size={20} /><input id="mail-search" type="search" aria-label="Search mail" placeholder="Search mail" disabled={!canUseMail} bind:value={searchText} />
    </form>
  {/snippet}
</TopBar>
<div class="frame" class:nav-collapsed={navCollapsed}>
  {#if navOpen}<button class="backdrop" aria-label="Close mail navigation" onclick={() => navOpen = false}></button>{/if}
  {#if !staffInbox}<button class="compose-trigger pill primary" disabled={!canUseMail} onclick={() => {
    if (!settings) leavePendingSettings();
    void compose();
  }}><Pencil size={19} /> Compose</button>{/if}
  <nav id="mail-nav" class:mobile-open={navOpen} aria-label="Mail navigation">
    <ul>
      {#each availableLinks as item (item.key)}
        {@const count = item.key === 'drafts' ? views?.drafts : views?.items.find((entry) => entry.view === item.key)?.unreadThreads}
        <li><button disabled={!canUseMail} aria-current={view === item.key ? 'page' : undefined} aria-describedby={count ? `count-${item.key}` : undefined} onclick={() => navigate(item.key)}><item.icon size={20} /><span>{item.text}</span>{#if count}<b aria-hidden="true">{count}</b>{/if}</button>{#if count}<span hidden id={`count-${item.key}`}>{count} {item.key === 'drafts' ? 'drafts' : 'unread'}</span>{/if}</li>
      {/each}
    </ul>
    <div class="nav-labels"><h2>Labels</h2><button class="icon" aria-label="Create label" disabled={!canUseMail} onclick={() => { newLabel = ''; labelError = ''; labelAction.clear(); labelDialog.showModal(); }}><Plus size={18} /></button></div>
    <ul>
      {#each labels as label, index (label.id)}
        <li><button aria-current={view === 'label' && labelId === label.id ? 'page' : undefined} onclick={() => navigate('label', label.id)}><i class={`dot color-${index % 4}`}></i><span>{label.name}</span></button></li>
      {/each}
    </ul>
    {#if canAdmin}<ul class="admin-entry"><li><button aria-current={admin ? 'page' : undefined} onclick={openAdmin}><Shield size={20} /> <span>Mail admin</span></button></li></ul>{/if}
  </nav>
  <main id="mail-content" class="card" bind:this={headingHost} tabindex="-1" aria-busy={initializing || busy}>
    {#if error}
      {#key checkAlertRevision}<p role="alert" class="notice warning">{error.message}</p>{/key}
    {/if}
    {#if settingsError}<p role="alert" class="notice warning">{settingsError}</p>{/if}
    {#each updateErrors as message (message)}<p role="alert" class="notice warning">{message}</p>{/each}
    {#if admin && canAdmin}
      <MailAdmin {api} onBack={returnToMail} onMailbox={mailboxCreated} />
    {:else if initializing}
      <p class="empty" role="status">Loading mail…</p>
    {:else if !session}
      <h1 class="list-heading" tabindex="-1" data-view-heading>Mail unavailable</h1>
      <button class="pill" onclick={initialize}>Try again</button>
    {:else if session.mailboxUnconfirmed}
      <h1 class="list-heading" tabindex="-1" data-view-heading>Mailbox not confirmed</h1>
      <p class="empty" role="status">{recoveringAccess ? 'Checking your mailbox…' : 'Your mail stays hidden until Mail can check your mailbox.'}</p>
      <p class="empty"><button class="pill" aria-disabled={recoveringAccess} onclick={retryMailbox}>Try again</button></p>
    {:else if !session.mailbox}
      <h1 class="list-heading" tabindex="-1" data-view-heading>No mailbox assigned</h1>
      <p class="empty">Ask a workspace administrator to assign you a mailbox.</p>
    {:else if settings}
      <MailSettings value={settings} {identities} limits={session.limits} onBack={returnToMail} onSave={(patch) => api.updateSettings(patch)} />
    {:else if thread}
      {#key thread.thread.id}
        <ThreadView conversation={thread} view={currentFilter().view} {labels} {api} {staffInbox} contentOrigin={session.features.htmlContent ? data.contentOrigin : undefined} drive={session.features.drive} m3={session.features.m3 === true} onBack={() => { leavePendingSettings(); void closeThread(); }} onUpdate={(change) => { if (thread) void update([thread.thread.id], change); }} onDownload={download} onSaveToDrive={saveToDrive} onCompose={(mode, message) => compose({ mode, message })} />
      {/key}
    {:else if view === 'drafts'}
      <h1 class="list-heading" tabindex="-1" data-view-heading>Drafts</h1>
      {#if busy}<p class="empty">Loading drafts…</p>
      {:else if drafts.length}<ul class="draft-list" aria-label="Drafts" tabindex="-1" data-paged-list>{#each drafts as item (item.id)}<li><button id={`draft-${item.id}`} onclick={() => compose(undefined, item.id)}>Open draft {item.subject || '(No subject)'}</button></li>{/each}</ul>
      {:else}<p class="empty">No drafts.</p>{/if}
    {:else}
      <div class="toolbar listbar">
        <input type="checkbox" aria-label="Select all conversations" checked={!!rows.length && rows.every((row) => selected.includes(row.id))} disabled={!rows.length || busy || mutating} onchange={(event) => selected = event.currentTarget.checked ? rows.map((row) => row.id) : []} />
        <button class="icon" aria-label="Refresh mail" disabled={busy || moreBusy} onclick={() => refresh(false, 'manual')}><RefreshCw size={19} /></button>
        {#if selected.length}
          {#if view === 'trash' || view === 'spam'}<button class="icon" aria-label="Move selected to Inbox" disabled={mutating || refreshingSearch} onclick={() => update(selected, { folder: 'inbox' })}><Inbox size={19} /></button>
          {:else}<button class="icon" aria-label="Archive selected" disabled={mutating || refreshingSearch} onclick={() => update(selected, { folder: 'archive' })}><Archive size={19} /></button>{#if !staffInbox}<button class="icon" aria-label="Delete selected" disabled={mutating || refreshingSearch} onclick={() => update(selected, { folder: 'trash' })}><Trash2 size={19} /></button>{/if}{/if}
        {/if}
        <span class="toolbar-spacer"></span><span class="muted tally">{rows.length} {rows.length === 1 ? 'conversation' : 'conversations'}</span>
      </div>
      <h1 class:sr-only={view === 'inbox'} class="list-heading" tabindex="-1" data-view-heading>{heading}</h1>
      {#if view === 'sent' && session.features.m3 && (sendActivity.length || sendsFailed)}
        <section class="send-activity" aria-labelledby="send-activity-heading">
          <h2 id="send-activity-heading">Recent send activity</h2>
          {#if sendsFailed}<p role="status">Could not load send activity. Refresh to try again.</p>{/if}
          <ul>
            {#each sendActivity as send (send.id)}
              <li>
                <div class="send-activity-row">
                  <span class="send-chip" role="status">{sendStatusLabel[send.state]}</span>
                  <span>{send.recipients.map(({ email }) => email).join(', ')}</span>
                  <time class="muted" datetime={send.createdAt}>{sendDate.format(new Date(send.createdAt))}</time>
                </div>
                {#if send.state === 'delayed' && send.delayedUntil}
                  <p>Next attempt <time datetime={send.delayedUntil}>{sendDate.format(new Date(send.delayedUntil))}</time></p>
                {/if}
                <SuppressedRecipients recipients={send.recipients} />
              </li>
            {/each}
          </ul>
        </section>
      {/if}
      {#if view === 'search'}
        <div class="filters" aria-label="Search filters">
          <button class="pill" onclick={() => addSearchFilter('from:')}>From</button><button class="pill" onclick={() => addSearchFilter('to:')}>To</button><button class="pill" onclick={() => addSearchFilter('subject:')}>Subject</button><button class="pill" onclick={() => addSearchFilter('has:attachment')}><Paperclip size={15} /> Has attachment</button><button class="pill" onclick={() => addSearchFilter('before:')}>Date</button>
        </div>
      {:else if view === 'spam' || view === 'trash'}<p class="expiry muted">Messages in {heading} are automatically removed after {session.limits.spamTrashRetentionDays} days.</p>{/if}
      {#if busy && !rows.length}<p class="empty">Loading conversations…</p>
      {:else if !rows.length && !pausedSearch}
        {#if searchFailure === 'error'}<p class="empty">Refresh mail to try the search again.</p>
        {:else}<p class="empty">{view === 'search' ? 'No conversations match your search.' : 'No conversations here.'}</p>{/if}
      {:else if rows.length}
        <span hidden id="unread-conversation">Unread conversation.</span>
        <span hidden id="has-attachments">Has attachments.</span>
        <ul class="mail-list" aria-label={heading} tabindex="-1" data-paged-list>
          {#each rows as row, index (row.id)}
            <li class="mail-row" class:unread={row.unread} class:chosen={selected.includes(row.id)}>
              <input type="checkbox" class="row-check" disabled={refreshingSearch} aria-label={`Select ${row.subject}`} checked={selected.includes(row.id)} onchange={() => toggleSelect(row.id)} />
              <button class="icon star" aria-label={`${row.starred ? 'Unstar' : 'Star'} ${row.subject}`} aria-pressed={row.starred} disabled={mutating || refreshingSearch} onclick={() => update([row.id], { starred: !row.starred })}><Star size={17} fill={row.starred ? 'currentColor' : 'none'} /></button>
              <button class="open-mail" disabled={refreshingSearch} id={`open-${row.id}`} aria-describedby={[row.unread ? 'unread-conversation' : '', row.hasAttachments ? 'has-attachments' : ''].filter(Boolean).join(' ') || undefined} onclick={(event) => {
                leavePendingSettings();
                updateErrors = [];
                void open(row.id, event.currentTarget);
              }}>
                <span class={`avatar row-avatar color-${index % 4}`} aria-hidden="true">{initials(row.from.name)}</span>
                <span class="sender">{row.from.name || row.from.email}{#if row.count > 1} <small>{row.count}</small>{/if}</span>
                <span class="snippet">{#each labels.filter((label) => row.labelIds.includes(label.id)) as label (label.id)}<span class="label-chip"><Tag size={11} />{label.name}</span>{/each}<span class="subject">{row.subject}</span><span class="preview"><span class="desktop"> – </span>{row.snippet}</span></span>
                {#if row.hasAttachments}<span class="paperclip"><Paperclip size={16} /></span>{/if}<time datetime={row.lastDate}>{shortDate.format(new Date(row.lastDate))}</time>
              </button>
            </li>
          {/each}
        </ul>
      {/if}
    {/if}
    {#if canUseMail && !thread && !settings && !admin}
      {#if pausedSearch && !busy && !moreBusy}
        <p class="empty" role="status">Mailbox recovery is taking longer than expected. Try again shortly.</p>
      {/if}
      {#if pausedSearch === 'refresh'}
        <div class="toolbar"><button class="pill" disabled={busy} onclick={() => refresh(true, 'manual')}>Retry search</button></div>
      {:else if cursor}
        <div class="toolbar"><button class="pill" disabled={busy || moreBusy} onclick={loadMore}>{moreBusy ? 'Loading…' : pausedSearch === 'more' ? 'Retry loading more' : 'Load more'}</button></div>
      {/if}
    {/if}
  </main>
</div>
<div class="status" class:sr-only={!status}><span role="status">{status}</span>{#if status}<button class="icon" aria-label="Dismiss notification" onclick={() => status = ''}>×</button>{/if}</div>
{#snippet undoNotices()}
  {#each queued as item (item.id)}
    <div class="send-notice">
      <span id={`queued-${item.id}`}>Message queued{#if item.subject}<small>{item.subject}</small>{/if}</span>
      <button class="pill" type="button" id={`undo-${item.id}`} aria-describedby={`queued-${item.id}`} aria-disabled={item.undoing} onclick={() => undo(item)}>Undo send</button>
    </div>
  {/each}
{/snippet}
{#snippet composeNotices()}
  {#if queued.length}<div class="compose-undo" role="region" aria-label="Queued messages">{@render undoNotices()}</div>{/if}
  <div class:sr-only={!undoFeedback} class="compose-feedback" role="status">{undoFeedback}</div>
{/snippet}
<div class="sr-only" role="status">
  {#if !draft && undoFeedback}{undoFeedback}{:else if queued.length}Message queued. Undo send available.{/if}
</div>
{#if draft}
  {@const activeDraft = draft}
  <Compose bind:this={composer} initial={activeDraft} {restoredEdits}
    quotedTextTruncated={truncatedQuotes.isQuotedTruncated(session, restoredEdits ?? activeDraft)}
    {identities} api={composeApi} m3={session?.features.m3 === true}
    draftUploads={session?.features.draftUploads ?? Boolean(session?.features.m3 || session?.features.fileLinks)}
    fileLinks={session?.features.fileLinks === true} limits={session?.limits} sendNotices={composeNotices}
    onClose={() => { if (draft === activeDraft) { draft = undefined; restoredEdits = undefined; void refresh(false, 'auto', navigation, true); } }}
    onStatus={(message) => { if (draft === activeDraft) status = message; }}
    onSent={(send, subject, keyboard) => { if (draft === activeDraft) sent(send, subject, keyboard); }} />
{:else if queued.length || undoFeedback}
  <div class="send-notices" popover="manual" bind:this={undoPopover} role="region" aria-label="Send notifications">
    {@render undoNotices()}
    {#if undoFeedback}
      <div class="send-notice">
        <span>{undoFeedback}</span>
        <button class="icon" aria-label="Dismiss undo notification" onclick={() => {
          undoFeedback = '';
          const next = queued[0];
          const focus = next ? document.getElementById(`undo-${next.id}`) : document.querySelector<HTMLElement>('.compose-trigger');
          focus?.focus();
        }}>×</button>
      </div>
    {/if}
  </div>
{/if}
<dialog bind:this={labelDialog} class="modal" aria-labelledby="label-heading" oncancel={(event) => { if (labelSaving) event.preventDefault(); }}>
  <form onsubmit={createLabel}>
    <h2 id="label-heading">New label</h2><label class="field">Label name<input required maxlength={session?.limits.labelNameChars} bind:value={newLabel} /></label>
    {#if labelError}<p role="alert">{labelError}</p>{/if}
    <div class="dialog-actions"><button class="pill" type="button" disabled={labelSaving} onclick={() => labelDialog.close()}>Cancel</button><button class="pill primary" disabled={labelSaving}>Create</button></div>
  </form>
</dialog>
