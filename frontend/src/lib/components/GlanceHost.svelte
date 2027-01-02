<script lang="ts">
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { _ } from '$lib/i18n';
 import { onMount } from 'svelte';
 import { embedsBlocked } from '$lib/desktopEmbeds';
 import EmbedNotice from './EmbedNotice.svelte';
 import { readableText } from './message/spoilerClick';
 import { glanceMediaKind } from '$lib/glanceTarget';
 import { glance, closeGlance, openGlance, openWebsiteGlance } from '$lib/glance';
 import { navigateToRef } from '$lib/navigateToRef';
 import { forumShareNavigation } from '$lib/forumReferences';
 import { isSpotLink } from '$lib/mapSpot';
 import { getServerUrl } from '$lib/serverUrl';
 import { channelHasMoreHistory, channelHasNewerHistory, channels, channelMessages, connected, joinChannel } from '$lib/socket';
 import { markNotOpened, roomsNotOpened } from '$lib/roomsNotOpened';
 import { createHistoryReader } from '$lib/historyView';
 import { rowsAt } from '$lib/historyRuns';
 import { isNearMessageBottom } from '$lib/messageViewport';
 import { followGrowth } from '$lib/actions/followGrowth';
 import { onSignedOutHere } from '$lib/authSession';
 import { modalFocus } from '$lib/actions/modalFocus';
 import { portal } from '$lib/actions/portal';
 import { groupMembership } from '$lib/groupAccess';
 import { activeServerUrl } from '$lib/serverUrl';
 import { currentUser } from '$lib/presenceIdentity';
 import { isLiveRoom } from '$lib/channelTypes';
 import type { NavRef } from '$lib/pendingNav';

 let Component = $state<any>(null);
 let props = $state<Record<string, unknown>>({});
 let error = $state('');
 let loading = $state(false);
 const channel = $derived($glance && 'ref' in $glance ? $channels.find(item => item.id === $glance.channelId) : undefined);
 /** The kind alone: a room list that arrives again must not take the preview down and open it anew. */
 const roomKind = $derived(channel?.type);
 // A chat is read here as anywhere else: with rows of its own, from its latest message on.
 let page = $state<HTMLElement>();
 let atEnd = true;
 const reader = createHistoryReader({ container: () => page, following: () => atEnd, follow: (latest) => { atEnd = latest; } });
 let historyKey = $state('');
 const messages = $derived(historyKey ? (rowsAt($channelMessages, historyKey) ?? []) : []);
 $effect(() => { if (messages.length && atEnd && page) page.scrollTop = page.scrollHeight; });
 /** The server has said what is in this room. It says so of an empty one too. */
 const answered = $derived($channelHasMoreHistory[historyKey] !== undefined);
 const waits = $derived(Boolean(historyKey) && !messages.length && !answered);
 const roomId = $derived(channel?.id ?? '');
 const notOpened = $derived(Boolean($roomsNotOpened[roomId]));
 // When it says nothing at all, the preview does.
 $effect(() => {
  const room = roomId;
  if (!room || !waits || !$connected || notOpened) return;
  const timer = setTimeout(() => markNotOpened(room), 30_000);
  return () => clearTimeout(timer);
 });
 function scrolled() {
  if (!page || !historyKey) return;
  atEnd = isNearMessageBottom(page, 80) && !$channelHasNewerHistory[historyKey];
  reader.scrolled(page);
 }
 /** What is said in a live room is for those inside: from here there is only its promise. */
 const live = $derived(channel?.type === 'text' && isLiveRoom(channel));
 const mediaKind = $derived($glance && 'url' in $glance ? glanceMediaKind($glance.url) : null);
 const title = $derived(channel?.name || ($glance && 'url' in $glance ? $glance.title || new URL($glance.url).hostname : $_('messages.zip_preview.preview.show')));

 $effect(() => {
  const target = $glance;
  Component = null; props = {}; error = ''; loading = !!target; historyKey = '';
  let active = true;
  if (!target || 'url' in target) { loading = false; return; }
  const id = target.channelId, ref = target.ref;
  const kind = roomKind;
  if (ref.kind !== 'place' && (!id || !kind)) { error = $_('glance.err_unavailable'); loading = false; return; }
  void (async () => {
   try {
    if (ref.kind === 'place') {
     const module = await import('$lib/addons/server-map/MapWorkspace.svelte');
     if (active) { Component = module.default; props = {variant: 'compact', initialPlaceId: ref.placeId, previewLayerId: ref.layerId ?? null, previewPoiId: ref.poiId ?? null, preview: true}; }
    } else if (kind === 'wiki') {
     const module = await import('./WikiChannel.svelte');
     if (active) { Component = module.default; props = {channelId: id, draftSurface: 'glance', previewPageId: ref.kind === 'wiki_page' ? ref.pageId : undefined}; }
    } else if (kind === 'forum') {
     const module = await import('./ForumChannel.svelte');
     if (active) { Component = module.default; props = {channelId: id, draftSurface: 'glance', previewPostId: ref.kind === 'forum_post' ? ref.postId : undefined}; }
    } else if (kind === 'gallery') {
     const module = await import('./GalleryChannel.svelte');
     if (active) { Component = module.default; props = {channelId: id, previewWorkId: ref.kind === 'gallery_work' ? ref.workId : undefined, preview: true}; }
    } else if (kind === 'lore') {
     const module = await import('./lore/LoreProjectWorkspace.svelte');
     if (active) { Component = module.default; props = {channelKey: id, projectName: channel?.name || 'Lore', serverUrl: getServerUrl(), accountId: String($currentUser?.dbUserId ?? ''), compactHeader: true, preview: true, initialFilePath: ref.kind === 'lore_file' ? ref.filePath : undefined}; }
    } else if (live) {
     return;
    } else if (kind === 'text') {
     historyKey = reader.read(id);
     void joinChannel(id);
     const module = await import('./MessageList.svelte');
     if (active) { Component = module.default; props = {channelId: id, messageDomScope: 'glance'}; }
    } else if (active) error = $_('glance.err_no_embed');
   } catch { if (active) error = $_('glance.err_load'); }
   finally { if (active) loading = false; }
  })();
  return () => { active = false; reader.stop(); };
 });

 async function proceed() {
  const target = $glance;
  if (!target) return;
  try {
   if ('url' in target) window.open(target.url, '_blank', 'noopener,noreferrer');
   else await navigateToRef(target.ref);
   closeGlance();
  } catch { error = $_('glance.err_open'); }
 }
 onMount(() => {
  const stopAuth = onSignedOutHere(closeGlance);
  const stopRevocation = groupMembership.onRevoked(({channelId}) => { if ($glance && 'ref' in $glance && $glance.channelId === channelId) closeGlance(); });
  let server: string | undefined, account: number | undefined;
  const stopServer = activeServerUrl.subscribe(next => { if (server !== undefined && server !== next) closeGlance(); server = next; });
  const stopAccount = currentUser.subscribe(next => { const id = next?.dbUserId; if (account !== undefined && account !== id) closeGlance(); account = id; });
  function intercept(event: MouseEvent) {
   if (!event.altKey || event.button !== 0 || !(event.target instanceof Element)) return;
   const node = event.target.closest<HTMLElement>('a[href], [data-ref-kind], [data-place-id]');
   if (!node || (node instanceof HTMLAnchorElement && node.getAttribute('href')?.startsWith('#'))) return;
   let ref: NavRef | null = null;
   const id = node.dataset.refId;
   if (node.dataset.placeId) ref = {kind:'place',placeId:node.dataset.placeId,layerId:node.dataset.placeLayerId,poiId:node.dataset.placePoiId};
   if (id) {
    if (node.dataset.refKind === 'channel') ref = {kind:'channel',channelId:id};
    if (node.dataset.refKind === 'wiki_page') ref = {kind:'wiki_page',pageId:id};
    if (node.dataset.refKind === 'forum_post') ref = {kind:'forum_post',postId:id};
    if (node.dataset.refKind === 'gallery_work') ref = {kind:'gallery_work',workId:id};
   }
   if (node instanceof HTMLAnchorElement) ref = forumShareNavigation(node.href, getServerUrl() || location.origin) || ref;
   if (ref?.kind === 'spot' || (node instanceof HTMLAnchorElement && isSpotLink(node.href))) return;
   const opened = ref ? openGlance(ref) : node instanceof HTMLAnchorElement && openWebsiteGlance(node.href, node.getAttribute('aria-label') || node.getAttribute('title') || readableText(node));
   if (opened || ref) {event.preventDefault();event.stopImmediatePropagation();}
  }
  document.addEventListener('click', intercept, true);
  return () => {stopAuth(); stopRevocation(); stopServer(); stopAccount(); document.removeEventListener('click', intercept, true); closeGlance();};
 });
</script>

{#if $glance}
 <!-- svelte-ignore a11y_click_events_have_key_events -->
 <div class="glance-backdrop" use:portal role="presentation" onclick={(event) => { if (event.target === event.currentTarget) closeGlance(); }}>
  <div class="glance-dialog" role="dialog" aria-modal="true" aria-label={$_('glance.dialog_label', { values: { title } })} tabindex="-1" use:modalFocus={closeGlance}>
   <header><strong>{title}</strong><button onclick={closeGlance} aria-label={$_('glance.close')}>✕</button></header>
   <div class="glance-page" bind:this={page} onscroll={scrolled} use:followGrowth={() => Boolean(historyKey) && atEnd}>
    {#if loading}<p role="status">{$_('glance.loading')}</p>{/if}
    {#if error}<p role="alert">{error}</p>{/if}
    {#if Component && channel?.type === 'text' && !messages.length}<p role="status">{$_(!$connected ? 'messages.not_here_yet' : answered ? 'chan_sidebar.no_recent_messages' : notOpened ? 'messages.did_not_open' : 'chan_sidebar.loading_recent')}</p>
    {:else if Component}{#key $glance}{#if channel?.type === 'text'}<Component {...props} {messages} {historyKey} />{:else}<Component {...props} />{/if}{/key}
    {:else if $glance && 'url' in $glance}
     {#if mediaKind === 'image'}<div class="glance-media"><img src={shownUrl($glance.url)} alt={title} onerror={() => error = $_('glance.err_image')} /></div>
     {:else if mediaKind === 'video'}<div class="glance-media"><video src={shownUrl($glance.url)} controls aria-label={title} onerror={() => error = $_('glance.err_video')}></video></div>
     {:else if mediaKind === 'audio'}<div class="glance-media"><audio src={shownUrl($glance.url)} controls aria-label={title} onerror={() => error = $_('glance.err_audio')}></audio></div>
     {:else if embedsBlocked()}<div class="glance-notice"><EmbedNotice name={new URL($glance.url).hostname} href={$glance.url} /></div>
     {:else}<p class="website-note">{$_('glance.website_note')}</p>
      <iframe title={$_('glance.iframe_title', { values: { title } })} src={shownUrl($glance.url)} sandbox="allow-scripts allow-forms allow-popups" referrerpolicy="no-referrer"></iframe>
     {/if}
    {:else if live && !loading}<p>{$_('live.promise')}</p>
    {/if}
   </div>
   <footer><span>{$_('glance.footer_hint')}</span><button onclick={proceed}>{$glance && 'url' in $glance ? $_('glance.continue_site') : $_('glance.continue_dest')} →</button></footer>
  </div>
 </div>
{/if}

<style>
 .glance-backdrop{position:fixed;inset:0;z-index:var(--z-modal,1000);background:var(--w-scrim);display:grid;place-items:center;padding:clamp(12px,4vw,48px);}
 .glance-dialog{width:min(100%,980px);height:min(82dvh,900px);display:flex;flex-direction:column;outline:none;color:var(--w-text);}
 header strong{font:600 calc(18px * var(--w-fs, 1))/1.2 var(--w-serif);}footer span{font-family:var(--w-mono);}header,footer{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 0;flex-shrink:0;}header strong{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
 button{border:1px solid var(--w-line-strong);border-radius:calc(10px * var(--w-rs, 1));background:var(--w-raise);color:var(--w-text);padding:8px 12px;cursor:pointer;}button:focus-visible{outline:2px solid var(--accent-primary);}
 .glance-page{position:relative;flex:1;min-height:0;overflow:auto;background:var(--w-bg2);border:1px solid var(--w-line-strong);border-radius:calc(14px * var(--w-rs, 1));box-shadow:0 20px 70px rgba(0,0,0,.4);}
 .glance-page>p{padding:16px;}iframe{width:100%;height:calc(100% - 60px);border:0;background:white;}.website-note,footer span{font-size:.8rem;color:var(--w-mute);}
 .glance-notice{padding:16px;}
 .glance-media{display:grid;place-items:center;min-height:100%;padding:16px;box-sizing:border-box;}.glance-media img,.glance-media video{max-width:100%;max-height:65dvh;object-fit:contain;}.glance-media audio{width:min(100%,600px);}
 .glance-page :global(.lightbox-backdrop){position:absolute;z-index:1;}
 @media(max-width:600px){.glance-dialog{height:90dvh;}footer span{display:none;}footer{justify-content:flex-end;}}
</style>
