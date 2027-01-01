<script lang="ts">
  /**
   * Settings › Storage (§8.9, §9.4): what this device keeps for this community, and the one
   * choice a member has here: whether chat messages may wait for a connection. Required app
   * actions are stated as a fact, not dressed as a control, and queue counts are words.
   */
  import { onMount } from 'svelte';
  import { get } from 'svelte/store';
  import { _ } from '$lib/i18n';
  import { brandName } from '$lib/branding';
  import { isTauriRuntime } from '$lib/tauri-platform';
  import { getWabiDB } from '$lib/wabidb';
  import { groupMembership } from '$lib/groupAccess';
  import { refusedEdits } from '$lib/messageEdits';
  import { unsentMessages } from '$lib/unsentMessages';
  import type { EditPayload, QueuedAction, ScopeStatus } from '$lib/wabidb/types';
  import Icon from './ui/Icon.svelte';
  import UnsentMessagesList from './UnsentMessagesList.svelte';

  let scopes = $state<ScopeStatus[]>([]);
  let queue = $state.raw<QueuedAction[]>([]);
  let ready = $state(false);
  let working = $state(false);
  let error = $state('');
  let notice = $state('');
  let olderOpen = $state(false);
  let mounted = false;
  const isTauri = isTauriRuntime();
  // Said once, under "Waiting on this device"; the rows above describe what they do.
  const NOT_READY = $_('storage_settings.not_ready', { values: { brand: brandName } });

  /** The member-facing scopes: chat sends can be switched; required app actions are a fact. */
  const chatScope = $derived(scopes.find((scope) => scope.scopeId === 'corechat') ?? null);
  const otherScopes = $derived(scopes.filter((scope) => scope.scopeId !== 'corechat' && scope.scopeId !== 'system' && scope.userControl !== 'always'));
  /** Everything but what has a place in the list below: this account's messages, and its edits that were not saved. */
  const actions = $derived(queue.filter((action) => !$unsentMessages.some(({ id }) => id === action.id)
    && !(action.type === 'edit-message' && action.status === 'failed' && (action.payload as EditPayload).messageId in $refusedEdits)));
  const failed = $derived(actions.filter((action) => action.status === 'failed'));
  const pending = $derived(actions.length - failed.length);
  const canRetry = $derived(failed.some((action) => action.retryable !== false && action.attemptedAt === undefined));
  const notSaved = $derived(Object.keys($refusedEdits).length);
  const queueWords = $derived([
    $unsentMessages.length ? $_('storage_settings.messages_here', { values: { count: $unsentMessages.length } }) : '',
    notSaved ? $_('storage_settings.edits_here', { values: { count: notSaved } }) : '',
    failed.length
      ? (failed.length === 1 ? $_('storage_settings.failed_one', { values: { count: failed.length } }) : $_('storage_settings.failed_many', { values: { count: failed.length } }))
      : pending
        ? (pending === 1 ? $_('storage_settings.pending_one', { values: { count: pending } }) : $_('storage_settings.pending_many', { values: { count: pending } }))
        : ''
  ].filter(Boolean).join(' ') || $_('storage_settings.nothing_waiting'));

  async function refreshQueue() {
    const db = getWabiDB();
    if (!db) { ready = false; return; }
    const all = await db.listQueue();
    if (!mounted) return;
    scopes = db.listScopes();
    // What another account or server has waiting here is not this person's, and does not go out while they are signed in.
    const realm = groupMembership.realm();
    queue = all.filter((action) => action.status !== 'synced' && (!action.authority || action.authority.realm === realm));
    ready = true;
  }

  /** Runs one action; a failure is said in `failure`'s words (the raw cause is only logged). */
  async function run(action?: () => Promise<void>, failure = NOT_READY) {
    if (working) return;
    working = true; error = ''; notice = '';
    try {
      await action?.();
      await refreshQueue();
    } catch (cause) {
      console.warn('[Storage] action failed:', cause);
      if (mounted) error = getWabiDB() ? failure : NOT_READY;
    } finally { if (mounted) working = false; }
  }

  async function retry() {
    await run(async () => {
      const db = getWabiDB();
      if (!db) throw new Error(get(_)('storage.archiveBoundary.queueUnavailable'));
      await db.retryFailed();
      if (mounted) notice = get(_)('storage.archiveBoundary.retryMarked');
    }, $_('storage_settings.retry_failed'));
  }

  async function toggleScope(scopeId: string, enable: boolean) {
    await run(async () => {
      const db = getWabiDB();
      if (!db) throw new Error(get(_)('storage.archiveBoundary.queueUnavailable'));
      if (enable) await db.enableScope(scopeId); else await db.disableScope(scopeId);
    }, $_('storage_settings.change_not_saved'));
  }

  function scopeLabel(scope: ScopeStatus): string {
    return scope.name || scope.scopeId;
  }

  onMount(() => {
    mounted = true;
    void run();
    const stop = getWabiDB()?.onChange(() => void refreshQueue().catch((cause) => console.warn('[Storage] could not read the queue:', cause)));
    return () => { mounted = false; stop?.(); };
  });
</script>

<div class="storage-settings">
  <section class="settings-block" aria-labelledby="storage-history-title">
    <h3 class="settings-block__title" id="storage-history-title">{$_('storage.archiveBoundary.title')}</h3>
    <p class="settings-block__hint">{$_('storage.archiveBoundary.explanation')}</p>
    {#if isTauri}<p class="storage-settings__note">{$_('storage.archiveBoundary.native')}</p>{/if}
    <button type="button" class="w-disclosure storage-settings__disclosure" aria-expanded={olderOpen} aria-controls="storage-older" onclick={() => (olderOpen = !olderOpen)}>
      <Icon name="chevRight" />{$_('storage_settings.older_saved')}
    </button>
    {#if olderOpen}
      <div class="w-disclosure__body" id="storage-older">
        <p class="storage-settings__note">{$_('storage.archiveBoundary.preserved')}</p>
      </div>
    {/if}
  </section>

  <section class="settings-block" aria-labelledby="storage-offline-title" aria-busy={working}>
    <h3 class="settings-block__title" id="storage-offline-title">{$_('storage_settings.offline_title')}</h3>
    <p class="settings-block__hint">{$_('storage.archiveBoundary.queueExplanation')}</p>

    {#if error}
      <div class="w-notice storage-settings__notice" role="alert">
        <Icon name="alert" />
        <p class="w-notice__title">{error}</p>
        <p class="w-notice__text">{$_('storage_settings.lost_note')}</p>
      </div>
    {/if}

    <div class="w-srows">
      <div class="w-srow">
        <div class="w-srow__text">
          <p class="w-srow__label" id="storage-chat-label">{$_('storage_settings.send_later')}</p>
          <p class="w-srow__hint">
            {#if ready && !chatScope}
              {$_('storage_settings.not_supported')}
            {:else}
              {$_('storage_settings.chat_waits', { values: { brand: brandName } })}
            {/if}
          </p>
        </div>
        <div class="w-srow__control">
          <button
            type="button"
            class="w-switch"
            role="switch"
            aria-labelledby="storage-chat-label"
            aria-checked={Boolean(chatScope?.enabled)}
            disabled={working || !ready || !chatScope || chatScope.userControl === 'always'}
            onclick={() => chatScope && toggleScope(chatScope.scopeId, !chatScope.enabled)}
          ></button>
        </div>
      </div>

      {#each otherScopes as scope (scope.scopeId)}
        <div class="w-srow">
          <div class="w-srow__text">
            <p class="w-srow__label" id={`storage-scope-${scope.scopeId}`}>{scopeLabel(scope)}</p>
            <p class="w-srow__hint">{$_('storage_settings.scope_waits', { values: { brand: brandName } })}</p>
          </div>
          <div class="w-srow__control">
            <button type="button" class="w-switch" role="switch" aria-labelledby={`storage-scope-${scope.scopeId}`} aria-checked={scope.enabled} disabled={working} onclick={() => toggleScope(scope.scopeId, !scope.enabled)}></button>
          </div>
        </div>
      {/each}

      <div class="w-srow">
        <div class="w-srow__text">
          <p class="w-srow__label">{$_('storage_settings.waiting_h')}</p>
          <p class="w-srow__hint" role="status">{ready ? queueWords : NOT_READY}{#if notice} {notice}{/if}</p>
        </div>
        <div class="w-srow__control">
          <button type="button" class="w-btn w-btn--sm w-btn--quiet" disabled={working} aria-busy={working} onclick={() => run()}>
            {$_('storage_settings.check_again')}
          </button>
          {#if canRetry}
            <button type="button" class="w-btn w-btn--sm" disabled={working || !ready} onclick={retry}>
              {$_('storage.offline.retry.button')}
            </button>
          {/if}
        </div>
      </div>
      <UnsentMessagesList />
    </div>
    <p class="storage-settings__note">{$_('storage_settings.always_wait')}</p>
  </section>
</div>
