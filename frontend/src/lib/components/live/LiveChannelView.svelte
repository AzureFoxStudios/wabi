<script lang="ts">
	import { _ } from '$lib/i18n';
  import { onMount, onDestroy, tick } from 'svelte';
    import type { Channel, Message } from '$lib/socket';
  import { currentUser, sendMessage, users, userLookup } from '$lib/socket';
  import { getSocket } from '$lib/socketConnection';
  import { joinChannel } from '$lib/channelStore';
  import { confirmAction } from '$lib/confirm';
  import { filterOutgoing } from '$lib/outgoingFilter';
  import { showToast } from '$lib/toast';
  import { mediaUrl } from '$lib/mediaUrl';
  import { inkFor } from '$lib/theme/identity';
  import ProfileMedia from '../ProfileMedia.svelte';
  import Icon from '../ui/Icon.svelte';

  const DEFAULT_TTL_MS = 10 * 60 * 1000;

  export let channel: Channel;
  export let liveTtlMs: number = DEFAULT_TTL_MS;
  export let afkAnnounce: boolean = true;

  let joined = false;
  /** How many people the server says are here; 0 means it has not said. */
  let liveCount = 0;
  let participants = new Map<string, { status: 'active' | 'afk' | 'you' }>();
  let messages: Message[] = [];
  let now = Date.now();
  let ageTicker: ReturnType<typeof setInterval> | null = null;
  let messageContainer: HTMLElement;
  let textInput = '';
  let showParticipants = false;

  function getLiveRenderWindow(): number {
    try {
      const v = localStorage.getItem('wabi:liveRenderWindow');
      if (v !== null) {
        const n = parseInt(v, 10);
        if (Number.isFinite(n) && n > 0) return n;
      }
    } catch {}
    return 250;
  }

  $: renderWindow = getLiveRenderWindow();

  function getBornAt(msg: Message): number {
    return (msg as any).bornAt ?? msg.timestamp;
  }

  function computeAgeClass(msg: Message): number {
    const bornAt = getBornAt(msg);
    const elapsed = now - bornAt;
    if (elapsed <= 0) return 1;
    const progress = elapsed / liveTtlMs;
    if (progress < 0.25) return 1;
    if (progress < 0.5) return 2;
    if (progress < 0.75) return 3;
    return 4;
  }

  function computeRemainingTime(msg: Message): string {
    const bornAt = getBornAt(msg);
    const elapsed = now - bornAt;
    const remaining = Math.min(liveTtlMs, Math.max(0, liveTtlMs - elapsed));
    const minutes = Math.ceil(remaining / 60000);
    if (minutes < 1) return $_('live.under_min');
    return $_('live.minutes', { values: { count: minutes } });
  }

  function handleSnapshot(payload: { channelId: string; messages: Message[] }) {
    if (payload.channelId !== channel.id) return;
    const msgs = Array.isArray(payload.messages) ? payload.messages : [];
    messages = msgs.slice(-renderWindow);
    void tick().then(() => messageContainer?.scrollTo({ top: messageContainer.scrollHeight }));
  }

  function handleMessage(payload: { channelId?: string; message?: Message }) {
    if (!payload?.channelId || !payload.message) return;
    if (payload.channelId !== channel.id) return;
    const msg = payload.message;
    if (msg.isDeleted) return;
    append(msg);
  }

  /** New lines are followed only by someone who is already reading the newest ones. */
  function append(msg: Message) {
    const box = messageContainer;
    const following = !box || box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    messages = [...messages, msg].slice(-renderWindow);
    if (following) void tick().then(() => messageContainer?.scrollTo({ top: messageContainer.scrollHeight }));
  }

  function handleMessageDeleted(payload: { channelId?: string; messageId?: string }) {
    if (!payload?.channelId || !payload.messageId) return;
    if (payload.channelId !== channel.id) return;
    const id = payload.messageId;
    const el = messageContainer?.querySelector(`[data-message-id="${id}"]`);
    if (el) {
      el.classList.add('live-msg-removing');
      setTimeout(() => {
        messages = messages.filter(m => m.id !== id);
      }, 300);
    } else {
      messages = messages.filter(m => m.id !== id);
    }
  }

  function handleLiveCount(payload: { channelId: string; count: number }) {
    if (payload.channelId !== channel.id) return;
    liveCount = payload.count;
  }

  function handlePresenceAfk(payload: { channelId: string; userId: string; username?: string }) {
    if (payload.channelId !== channel.id) return;
    const uid = payload.userId;
    const isYou = uid === $currentUser?.id;
    participants.set(uid, { status: isYou ? 'you' : 'afk' });
    participants = new Map(participants);
    if (afkAnnounce && payload.username) {
      appendSystemLine($_('live.afk_line', { values: { name: payload.username } }));
    }
  }

  function handlePresenceBack(payload: { channelId: string; userId: string; username?: string }) {
    if (payload.channelId !== channel.id) return;
    const uid = payload.userId;
    const isYou = uid === $currentUser?.id;
    participants.set(uid, { status: isYou ? 'you' : 'active' });
    participants = new Map(participants);
    if (afkAnnounce && payload.username) {
      appendSystemLine($_('live.back_line', { values: { name: payload.username } }));
    }
  }

  function appendSystemLine(text: string) {
    const systemMsg: Message = {
      id: `system-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      user: '',
      userId: '',
      color: '',
      text,
      timestamp: Date.now(),
      isDeleted: false,
      clientMessageId: undefined,
      senderStableId: undefined,
      type: 'text' as any
    };
    append(systemMsg);
  }

  function handleJoin() {
    joined = true;
    joinChannel(channel.id);
  }

  async function handleLeave() {
    const agreed = await confirmAction({
      title: $_('live_leave.title'),
      body: `${$_('live_leave.scrollback')} ${$_('live_leave.rejoin')}`,
      confirm: $_('live_leave.leave'),
      cancel: $_('live_leave.stay')
    });
    if (!agreed) return;
    showParticipants = false;
    joined = false;
    messages = [];
    participants = new Map();
  }

  async function handleSend() {
    const typed = textInput;
    const text = filterOutgoing(typed.trim());
    if (!text) return;
    textInput = '';
    const sent = await sendMessage(channel.id, text, 'text');
    if (sent.ok) {
      if (sent.queuedOffline) showToast($_('delivery.queued'), 'info');
      return;
    }
    // What did not leave comes back into the field, before anything typed since.
    textInput = textInput ? `${typed} ${textInput}` : typed;
    showToast($_('channel_picker.not_sent'), 'error');
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      void handleSend();
    }
  }

  function getUserDisplayName(uid: string): string {
    const u = $userLookup?.[uid];
    if (u) return u.username || u.id || uid;
    const found = $users.find(u => u.id === uid);
    return found?.username || found?.handle || uid;
  }

  $: participantEntries = [...participants.entries()].sort((a, b) => {
    const order = { you: 0, active: 1, afk: 2 };
    return (order[a[1].status] || 3) - (order[b[1].status] || 3);
  });

  onMount(() => {
    ageTicker = setInterval(() => { now = Date.now(); }, 10000);
    const sock = getSocket();
    if (!sock) return;
    sock.on('live-buffer-snapshot', handleSnapshot);
    sock.on('live-count', handleLiveCount);
    sock.on('presence-afk', handlePresenceAfk);
    sock.on('presence-back', handlePresenceBack);
    sock.on('message', handleMessage);
    sock.on('message-deleted', handleMessageDeleted);
    joinChannel(channel.id);
  });

  onDestroy(() => {
    if (ageTicker) clearInterval(ageTicker);
    const sock = getSocket();
    if (!sock) return;
    sock.off('live-buffer-snapshot', handleSnapshot);
    sock.off('live-count', handleLiveCount);
    sock.off('presence-afk', handlePresenceAfk);
    sock.off('presence-back', handlePresenceBack);
    sock.off('message', handleMessage);
    sock.off('message-deleted', handleMessageDeleted);
  });
</script>

{#if !joined}
  <div class="live-door">
    <h2>{channel.name}</h2>
    {#if channel.topic || channel.description}<p class="live-topic">{channel.topic || channel.description}</p>{/if}
    <p>{$_('live.promise')}</p>
    <div class="live-door__act">
      <button type="button" class="w-btn w-btn--primary" on:click={handleJoin}>{$_('live.join')}</button>
      {#if liveCount > 0}<span class="live-now">{liveCount === 1 ? $_('live.now_one') : $_('live.now_many', { values: { count: liveCount } })}</span>{/if}
    </div>
  </div>
{:else}
  <div class="live-room">
    <div class="live-bar">
      <span class="live-state"><i class="w-dot w-dot--online" aria-hidden="true"></i>{$_('live.connected')}</span>
      <span class="live-note">{$_('live.promise')}</span>
      {#if participantEntries.length > 0}
        <button type="button" class="w-btn w-btn--quiet w-btn--sm" aria-expanded={showParticipants} on:click={() => (showParticipants = !showParticipants)}>
          <Icon name="users" size={16} />{$_('live.participants')}{#if liveCount > 0}<span class="w-count">{liveCount}</span>{/if}
        </button>
      {:else if liveCount > 0}
        <span class="live-now">{liveCount === 1 ? $_('live.now_one') : $_('live.now_many', { values: { count: liveCount } })}</span>
      {/if}
      <button type="button" class="w-btn w-btn--sm" on:click={() => void handleLeave()}>{$_('live_leave.leave')}</button>
    </div>

    <div class="live-body">
      <div class="live-lines" bind:this={messageContainer} role="log" aria-label={channel.name}>
        {#each messages as msg (msg.id)}
          {#if msg.userId}
            {@const author = $userLookup?.[msg.userId]}
            {@const remaining = computeRemainingTime(msg)}
            <div class="live-line" data-age={computeAgeClass(msg)} data-message-id={msg.id} title={$_('live.fades_in', { values: { time: remaining } })}>
              <span class="live-stamp" style={$inkFor(author?.color || msg.color)}>
                {#if author?.profilePicture}<ProfileMedia src={mediaUrl(author.profilePicture)} decorative />{:else}{msg.user?.charAt(0)?.toUpperCase() || '?'}{/if}
              </span>
              <div class="live-said">
                <strong style={$inkFor(author?.color || msg.color)}>{msg.user || $_('gallery.unknown_creator')}</strong>
                <p>{msg.text}</p>
              </div>
              <span class="live-left" aria-hidden="true">{remaining}</span>
            </div>
          {:else}
            <p class="live-aside" data-message-id={msg.id}>{msg.text}</p>
          {/if}
        {/each}
      </div>

      {#if showParticipants && participantEntries.length > 0}
        <aside class="live-people" aria-label={$_('live.participants')}>
          <h3 class="w-kicker">{$_('live.participants')}</h3>
          <ul>
            {#each participantEntries as [uid, p] (uid)}
              <li class:is-afk={p.status === 'afk'}>
                <span class="live-stamp is-small" style={$inkFor($userLookup?.[uid]?.color)}>
                  {#if $userLookup?.[uid]?.profilePicture}<ProfileMedia src={mediaUrl($userLookup[uid].profilePicture)} decorative />{:else}{getUserDisplayName(uid).charAt(0).toUpperCase()}{/if}
                </span>
                <span class="live-name">{getUserDisplayName(uid)}</span>
                {#if p.status === 'afk'}<span class="w-tag">{$_('live.afk_chip')}</span>{:else if p.status === 'you'}<span class="w-tag">{$_('admin.you')}</span>{/if}
              </li>
            {/each}
          </ul>
        </aside>
      {/if}
    </div>

    <form class="live-foot" on:submit|preventDefault={handleSend}>
      <input class="w-field" type="text" placeholder={$_('live.send_placeholder')} aria-label={$_('live.send_placeholder')} maxlength="20000" bind:value={textInput} on:keydown={handleKeydown} />
      <button type="submit" class="w-ibtn" disabled={!textInput.trim()} aria-label={$_('camera.send')} title={$_('camera.send')}><Icon name="send" /></button>
    </form>
  </div>
{/if}

<style>
  /* The door: the room's name, what it promises and the one thing to do. */
  .live-door {
    display: grid;
    align-content: center;
    gap: 12px;
    box-sizing: border-box;
    max-width: 560px;
    height: 100%;
    margin-inline: auto;
    padding: 32px var(--w-gutter);
  }
  .live-door h2 {
    margin: 0;
    font: var(--w-t-display);
    overflow-wrap: anywhere;
  }
  .live-door p {
    margin: 0;
    color: var(--w-mute);
    font: var(--w-t-read);
  }
  .live-door .live-topic {
    color: var(--w-text);
  }
  .live-door__act {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px 16px;
    margin-top: 12px;
  }
  .live-now {
    color: var(--w-faint);
    font: var(--w-t-mono);
    font-variant-numeric: tabular-nums;
  }

  .live-room {
    display: grid;
    grid-template-rows: auto minmax(0, 1fr) auto;
    height: 100%;
  }
  .live-bar {
    display: flex;
    align-items: center;
    gap: 12px;
    box-sizing: border-box;
    min-height: 44px;
    padding: 6px var(--w-gutter);
    border-bottom: var(--w-bw) solid var(--w-line);
  }
  .live-state {
    display: inline-flex;
    flex: none;
    align-items: center;
    gap: 8px;
    font: var(--w-t-label-sm);
  }
  .live-note {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    color: var(--w-mute);
    font: var(--w-t-small);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .live-body {
    display: flex;
    min-height: 0;
  }
  .live-lines {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    padding: 12px var(--w-gutter);
    overflow-y: auto;
  }
  /* Short rooms sit on the composer, like every other stream. */
  .live-lines > :first-child {
    margin-top: auto;
  }
  .live-line {
    display: grid;
    grid-template-columns: 32px minmax(0, 1fr) auto;
    align-items: start;
    gap: 12px;
    padding-block: 6px;
    transition: opacity var(--w-dur-1) var(--w-ease);
  }
  .live-line[data-age='2'] {
    opacity: 0.82;
  }
  .live-line[data-age='3'] {
    opacity: 0.66;
  }
  .live-line[data-age='4'] {
    opacity: 0.5;
  }
  .live-line:hover {
    opacity: 1;
  }
  .live-lines :global(.live-msg-removing) {
    opacity: 0;
  }
  .live-stamp {
    display: grid;
    place-items: center;
    width: 32px;
    height: 32px;
    overflow: hidden;
    border-radius: var(--w-avr);
    background: var(--disc, var(--w-raise));
    color: var(--on, var(--w-text));
    font: 600 calc(14px * var(--w-fs)) / 1 var(--w-serif);
    user-select: none;
  }
  .live-stamp.is-small {
    width: 24px;
    height: 24px;
    font-size: calc(12px * var(--w-fs));
  }
  .live-stamp :global(:is(img, canvas, video)) {
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .live-said strong {
    color: var(--ink, var(--w-text));
    font: var(--w-t-label);
  }
  .live-said p {
    margin: 0;
    font: var(--w-t-chat);
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }
  .live-left {
    padding-top: 3px;
    color: var(--w-faint);
    font: var(--w-t-mono);
    font-variant-numeric: tabular-nums;
  }
  .live-aside {
    margin: 0;
    padding: 6px 0 6px 44px;
    color: var(--w-mute);
    font: var(--w-t-small);
  }

  .live-people {
    flex: none;
    box-sizing: border-box;
    width: 232px;
    padding: 16px;
    overflow-y: auto;
    border-left: var(--w-bw) solid var(--w-line);
  }
  .live-people h3 {
    margin: 0 0 8px;
  }
  .live-people ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .live-people li {
    display: flex;
    align-items: center;
    gap: 10px;
    min-height: 36px;
    font: var(--w-t-ui);
  }
  .live-people li.is-afk .live-name {
    color: var(--w-mute);
  }
  .live-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .live-foot {
    display: flex;
    align-items: center;
    gap: 8px;
    box-sizing: border-box;
    min-height: var(--w-foot);
    padding: 12px var(--w-gutter);
    border-top: var(--w-bw) solid var(--w-line);
  }
  .live-foot .w-field {
    flex: 1;
    min-width: 0;
  }

  @media (max-width: 640px) {
    .live-note {
      display: none;
    }
    .live-state {
      flex: 1;
    }
    .live-people {
      width: 180px;
    }
  }
</style>
