<script lang="ts">
	import { canLaunchSteam } from '$lib/desktopEmbeds';
  import { confirmAction, splitQuestion } from '$lib/confirm';
	import { _ } from '$lib/i18n';
  import { onMount, untrack } from 'svelte';
  import { channels, currentUser } from '$lib/socket';
  import BaseModal from '$lib/components/BaseModal.svelte';
  import EmptyState from '$lib/components/ui/EmptyState.svelte';
  import Icon from '$lib/components/ui/Icon.svelte';
  import LoadLine from '$lib/components/ui/LoadLine.svelte';
  import Notice from '$lib/components/ui/Notice.svelte';
  import Select from '$lib/components/ui/Select.svelte';
  import Switch from '$lib/components/ui/Switch.svelte';
  import { manualGame } from './manualGame';
  import { NoGamesAnswer, ownGameClient } from './client';
  import { COVER_INK } from './cover';
  import GameCover from './GameCover.svelte';
  import GameFind from './GameFind.svelte';
  import { newLocalGameKey } from './localGameKey';
  import { playedFor } from './playTime';
  import { steamLibrary } from './steamLibrary.svelte';
  import { awaitSteam } from './steamReturn';
  import { board, selections, privateSelection, safeAuthorizeUrl, steamAppId, steamLaunchUrl, steamStoreUrl,
    type GameBoard, type GameSelection, type GamePublicBoard, type LibraryGame, type LinkFlow, type Member } from './model';
  import type { GamesRequest } from './navigation';
  let { request, onclose }: { request: GamesRequest; onclose: () => void } = $props();
  const own = $derived(!request.profileId || request.profileId === request.owner);
  let tab = $state<'board'|'steam'|'match'>(untrack(()=>request.tab));
  let saved = $state<GameBoard|null>(null);
  let draft = $state<GameSelection[]>([]);
  let showLink = $state(false);
  let publicLink = $state<string|null>(null);
  let busy = $state(false), loading = $state(true), error = $state(''), notice = $state('');
  let flow = $state<LinkFlow|null>(null), receipt = $state('');
  let search = $state('');
  let newTitle = $state(''), newId = $state('');
  let channel = $state(untrack(()=>request.channelId));
  let members = $state<Member[]>([]), chosen = $state<string[]>(untrack(()=>[request.owner]));
  let matches = $state<LibraryGame[]|null>(null);
  let openKey = $state('');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let alive = true, memberVersion=0;
  const client = ownGameClient();
  const capabilities = $derived(steamLibrary.can), library = $derived(steamLibrary.games);
  const dirty = $derived(!!saved && (JSON.stringify(draft)!==JSON.stringify(saved.entries) || showLink!==saved.showSteamLink));
  const filtered = $derived(library.filter(g=>g.title.toLocaleLowerCase().includes(search.toLocaleLowerCase())).slice(0,100));
  const taken = $derived(new Set(draft.map(game=>game.key)));
  const sharedCount = $derived(draft.filter(g=>g.visibility==='server').length);
  function fail(e: unknown) { if(alive && client.active()) error=e instanceof NoGamesAnswer?$_(e.key):e instanceof Error?e.message:$_('games_ws.could_not_complete'); }
  function apply(next: GameBoard) {saved=next;draft=structuredClone($state.snapshot(next.entries));showLink=next.showSteamLink;}
  async function reload() {
    if(busy || (dirty && !(await confirmAction({ ...splitQuestion($_('games_ws.confirm_discard_reload')), confirm: $_('common.discard'), cancel: $_('common.cancel'), danger: true })))) return;
    loading=true;error='';notice='';
    try {
      if(own) {
        const [loaded]=await Promise.all([client.request('/games/me').then(board),steamLibrary.ask(client)]);
        apply(loaded);void steamLibrary.load(client,loaded.steamId);
      }
      else {
        const value=await client.request<GamePublicBoard>(`/games/profile/${encodeURIComponent(request.profileId||'')}`);
        draft=selections(value.entries).filter(e=>e.visibility==='server');
        publicLink=typeof value.steamProfileUrl==='string' && /^https:\/\/steamcommunity\.com\/profiles\/[0-9]{17}\/$/.test(value.steamProfileUrl)?value.steamProfileUrl:null;
      }
    } catch(e) {fail(e);} finally {if(alive) loading=false;}
  }
  onMount(() => {
    void reload();
    if(channel && own) void loadMembers();
    const hide=()=>{matches=null;};
    document.addEventListener('visibilitychange',hide);
    return ()=>{alive=false;client.dispose();flow=null;receipt='';clearTimeout(timer);document.removeEventListener('visibilitychange',hide);};
  });
  async function close() {if(!dirty || (await confirmAction({ ...splitQuestion($_('games_ws.confirm_discard')), confirm: $_('common.discard'), cancel: $_('common.cancel'), danger: true }))) onclose();}
  async function act(work:()=>Promise<void>) {
    if(busy || !client.active()) return;busy=true;error='';notice='';
    try {await work();} catch(e) {fail(e);} finally {if(alive) busy=false;}
  }
  function add(game: LibraryGame) {
    if(taken.has(game.key)) {notice=$_('games_ws.already_on_board');return;}
    if(draft.length>=64) {error=$_('games_ws.max_games');return;}
    try {draft=[privateSelection({key:game.key||newLocalGameKey(),title:game.title}),...draft];notice=$_('games_ws.added_private');} catch(e) {fail(e);}
  }
  function addManual() {
    try {
      const game=manualGame(newTitle,newId,library);
      const before=draft.length;add(game);if(draft.length>before) {newTitle='';newId='';}
    } catch(e) {fail(e);}
  }
  async function save() {
    if(!saved) return;
    await act(async()=>{const entries=selections($state.snapshot(draft));
      apply(board(await client.request('/games/me','PUT',{revision:saved!.revision,entries,showSteamLink:showLink})));
      notice=$_('games_ws.board_saved');matches=null;});
  }
  async function startLink() {
    if(!saved || dirty) {error=$_('games_ws.save_or_discard');return;}
    // Opened by the click itself; a browser blocks one that opens later. The link below stays for when it did not.
    const tab=canLaunchSteam()?window.open('','_blank'):null;if(tab) tab.opener=null;
    await act(async()=>{const next=await client.request<LinkFlow>('/steam/link/start','POST',{revision:saved!.revision});
      const url=safeAuthorizeUrl(next.authorizeUrl);flow=next;receipt='';tab?.location.replace(url);});
    if(!flow) tab?.close();
  }
  $effect(()=>{const ticket=flow?.ticket;if(!ticket) return;return awaitSteam(ticket,async(code)=>{receipt=code;await finishLink();return !flow;});});
  async function finishLink() {
    if(!flow) return;
    await act(async()=>{const next=board(await client.request('/steam/link/complete','POST',{ticket:flow!.ticket,proof:flow!.proof,receipt:receipt.trim()}));
      const edits=JSON.stringify(draft)===JSON.stringify(saved!.entries)?null:$state.snapshot(draft);
      apply(next);if(edits) draft=edits;
      flow=null;receipt='';notice=$_('games_ws.steam_connected_notice');void steamLibrary.load(client,next.steamId);});
  }
  async function disconnect() {
    if(!saved || dirty || !(await confirmAction({ ...splitQuestion($_('games_ws.confirm_disconnect')), confirm: $_('ask.disconnect'), cancel: $_('common.cancel'), danger: true }))) return;
    await act(async()=>{apply(board(await client.request('/steam/unlink','POST',{revision:saved!.revision})));flow=null;steamLibrary.forgetGames();notice=$_('games_ws.steam_disconnected');});
  }
  async function loadMembers() {
    const version=++memberVersion;matches=null;members=[];chosen=[request.owner];
    if(!channel) return;
    try {const result=await client.request<{members:Member[]}>(`/games/members/${encodeURIComponent(channel)}`);
      if(version===memberVersion) members=result.members;
    } catch(e) {if(version===memberVersion) fail(e);}
  }
  async function compare() {
    await act(async()=>{const result=await client.request<{games:LibraryGame[]}>('/games/match','POST',{channelId:channel,participantIds:chosen});
      matches=result.games;clearTimeout(timer);timer=setTimeout(()=>{matches=null;notice=$_('games_ws.comparison_expired');},30000);});
  }
  async function copy(text: string) {try {await navigator.clipboard.writeText(text);notice=$_('games_ws.copied');} catch {error=$_('games_ws.clipboard_failed');}}
  async function launch(key: string) {
    const url=steamLaunchUrl(key);if(!url) return;
    if((await confirmAction({ ...splitQuestion($_('games_ws.confirm_launch')), confirm: $_('ask.launch'), cancel: $_('common.cancel') }))) {window.location.href=url;notice=$_('games_ws.launch_requested');}
  }
  function setTags(game: GameSelection, raw: string) {game.tags=[...new Set(raw.split(',').map(s=>s.trim()).filter(Boolean))];}
  const tabs = $derived([['board',$_('games_ws.tab_board')],['steam',$_('games_ws.tab_steam')],['match',$_('games_ws.tab_match')]] as const);
  const audience = $derived([{value:'private',label:$_('games_ws.only_me'),icon:'lock' as const},{value:'server',label:$_('games_ws.server_members'),icon:'users' as const}]);
  const rooms = $derived($channels.map(ch=>({value:String(ch.id),label:ch.name || $_('games_ws.conversation_label')})));
  function about(game: GameSelection): string {
    return [game.key.startsWith('steam:')?$_('games_ws.steam_game'):$_('games_ws.custom_game'), game.platform, ...game.tags].filter(Boolean).join(' · ');
  }
</script>

<BaseModal isOpen={true} onClose={close} size="lg" padded overlayZIndex="var(--z-settings-nested, 10000)" title={own?$_('games_ws.title_own'):$_('games_ws.title_other', { values: { label: request.label } })} subtitle={$_('games_ws.subtitle')}>
  <section class="games">
    {#if own}
      <nav aria-label={$_('games_ws.nav_label')}>
        {#each tabs as [id, label] (id)}
          <button type="button" aria-current={tab===id ? 'page' : undefined} onclick={()=>{tab=id;error='';}}>{label}</button>
        {/each}
      </nav>
    {/if}
    {#if error}<Notice title={error} ondismiss={()=>(error='')} />{/if}
    {#if notice}<Notice tone="info" title={notice} ondismiss={()=>(notice='')} />{/if}

    {#if loading}<LoadLine active label={$_('games_ws.loading_board')} />
    {:else if own && !saved}<Notice title={$_('games_ws.board_load_failed')} onretry={reload} retryLabel={$_('games_ws.retry')} />
    {:else if tab==='board' || !own}
      {#if own}
        <GameFind {client} {library} {taken} store={capabilities?.search===true} disabled={busy || draft.length>=64} label={$_('games_ws.add_game')} placeholder={$_(capabilities?.search?'gpick.find_hint':'gpick.type_hint')} onpick={add} />
        <details class="code"><summary>{$_('games_ws.by_code')}</summary>
          <form class="add" onsubmit={(e)=>{e.preventDefault();addManual();}}>
            <label class="entry"><span class="w-label">{$_('games_ws.game_title')}</span><input class="w-field" required maxlength="120" bind:value={newTitle} disabled={busy} /></label>
            <label class="entry"><span class="w-label">{$_('games_ws.game_identifier')}</span><input class="w-field" required bind:value={newId} placeholder={$_('games_ws.paste_link')} disabled={busy} /></label>
            <button class="w-btn" type="submit" disabled={busy || draft.length>=64}><Icon name="plus" />{$_('games_ws.add_game')}</button>
          </form>
        </details>
      {/if}
      <header class="rule">
        <h3>{own?$_('games_ws.your_games'):$_('games_ws.game_board')}{#if draft.length}<span class="w-count">{draft.length}</span>{/if}</h3>
        <p class="note">{own?$_('games_ws.shared_count', { values: { count: sharedCount } }):$_('games_ws.member_shared_only')}</p>
        {#if publicLink}<a class="w-btn w-btn--sm" href={publicLink} target="_blank" rel="noopener noreferrer">{$_('games_ws.steam_profile')}</a>{/if}
        {#if own}<button type="button" class="w-ibtn w-ibtn--sm" onclick={reload} disabled={busy} aria-label={$_('games_ws.reload')} title={$_('games_ws.reload')}><Icon name="refresh" /></button>{/if}
      </header>
      {#if draft.length===0}
        <EmptyState as="h4" icon="gamepad" title={own?$_('games_ws.start_with_game'):$_('games_ws.no_shared_games')} text={own?$_('games_ws.empty_own_hint'):undefined} />
      {/if}
      <div class="list" style={COVER_INK}>
        {#each draft as game (game.key)}
          {@const open = openKey===game.key}
          <article class="game">
            <div class="row">
              <span class="cover" aria-hidden="true"><GameCover key={game.key} title={game.title} /></span>
              <div class="what"><h4>{game.title}</h4><p>{about(game)}</p></div>
              <div class="marks">
                {#if game.rotation}<span class="w-tag">{$_('games_ws.in_rotation')}</span>{/if}
                {#if game.favorite}<span class="fav" role="img" title={$_('games_ws.favorite')} aria-label={$_('games_ws.favorite')}><Icon name="star" size={14} /></span>{/if}
                {#if own}<button type="button" class="seen seen--key" title={$_('games_ws.who_can_see')} aria-label="{$_('games_ws.who_can_see')} {game.visibility==='private'?$_('games_ws.only_me'):$_('games_ws.server_members')}" disabled={busy} onclick={()=>{game.visibility=game.visibility==='private'?'server':'private';}}><Icon name={game.visibility==='private'?'lock':'users'} size={14} />{game.visibility==='private'?$_('games_ws.only_me'):$_('games_ws.server_members')}</button>
                {:else if game.invitations}<span class="w-tag"><span class="w-dot w-dot--ok"></span>{$_('games_ws.open_invitations')}</span>{/if}
              </div>
              {#if own}<button type="button" class="w-ibtn w-ibtn--sm turn" aria-expanded={open} aria-label={$_('games_ws.edit_game', { values: { title: game.title } })} title={$_('games_ws.edit_game', { values: { title: game.title } })} onclick={()=>(openKey=open?'':game.key)}><Icon name="chevDown" /></button>{/if}
            </div>
            {#if !own && game.note}<p class="said">{game.note}</p>{/if}
            {#if own && open}
              <fieldset class="edit" disabled={busy}>
                <div class="pair">
                  <label class="entry"><span class="w-label">{$_('games_ws.platform_edition')}</span><input class="w-field" maxlength="40" bind:value={game.platform} placeholder={$_('games_ws.platform_ph')} /></label>
                  <label class="entry"><span class="w-label">{$_('games_ws.play_prefs')}</span><input class="w-field" value={game.tags.join(', ')} onchange={(e)=>setTags(game,e.currentTarget.value)} placeholder={$_('games_ws.play_prefs_ph')} /></label>
                </div>
                <label class="entry"><span class="w-label">{$_('games_ws.note')}</span><textarea class="w-field" rows="2" maxlength="300" bind:value={game.note} placeholder={$_('gpick.note_hint')}></textarea></label>
                <div class="w-srows">
                  <div class="w-srow"><span class="w-srow__text"><span class="w-srow__label">{$_('games_ws.who_can_see')}</span></span><Select ariaLabel={$_('games_ws.who_can_see')} options={audience} value={game.visibility} onchange={(value)=>{game.visibility=value as GameSelection['visibility'];}} /></div>
                  <div class="w-srow"><span class="w-srow__text"><span class="w-srow__label">{$_('games_ws.open_invitations')}</span>{#if game.invitations && game.visibility==='private'}<span class="w-srow__hint">{$_('games_ws.private_no_match')}</span>{/if}</span><Switch checked={game.invitations} label={$_('games_ws.open_invitations')} onchange={(on)=>{game.invitations=on;}} /></div>
                  <div class="w-srow"><span class="w-srow__text"><span class="w-srow__label">{$_('games_ws.in_rotation')}</span></span><Switch checked={game.rotation} label={$_('games_ws.in_rotation')} onchange={(on)=>{game.rotation=on;}} /></div>
                  <div class="w-srow"><span class="w-srow__text"><span class="w-srow__label">{$_('games_ws.favorite')}</span></span><Switch checked={game.favorite} label={$_('games_ws.favorite')} onchange={(on)=>{game.favorite=on;}} /></div>
                </div>
              </fieldset>
            {/if}
            {#if !own || open}
              <div class="acts">
                {#if steamStoreUrl(game.key)}
                  {#if canLaunchSteam()}<button type="button" class="w-btn w-btn--sm" onclick={()=>launch(game.key)}><Icon name="play" />{$_('games_ws.launch_game')}</button>{/if}
                  <a class="w-btn w-btn--sm w-btn--quiet" href={steamStoreUrl(game.key)!} target="_blank" rel="noopener noreferrer">{$_('games_ws.view_on_steam')}</a>
                {/if}
                <button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={()=>copy(game.key)}>{$_('games_ws.copy_game_code')}</button>
                {#if own}<button type="button" class="w-btn w-btn--sm w-btn--danger last" disabled={busy} onclick={()=>{draft=draft.filter(e=>e.key!==game.key);}}>{$_('games_ws.remove_from_board')}</button>{/if}
              </div>
            {/if}
          </article>
        {/each}
      </div>
    {:else if tab==='steam'}
      <div class="part"><h3>{$_('games_ws.connection_title')}</h3><p class="note">{$_('games_ws.connection_desc')}</p>
        {#if saved?.steamId}
          <div class="w-srows">
            <div class="w-srow"><span class="w-srow__text"><span class="w-srow__label"><span class="w-dot w-dot--ok"></span> {$_('games_ws.steam_connected')}</span><span class="w-srow__hint w-mono">{saved.steamId}</span></span><button type="button" class="w-btn w-btn--sm" onclick={disconnect} disabled={busy || dirty}>{$_('games_ws.disconnect')}</button></div>
            <div class="w-srow"><span class="w-srow__text"><span class="w-srow__label">{$_('games_ws.show_profile')}</span></span><Switch checked={showLink} disabled={busy} label={$_('games_ws.show_profile')} onchange={(on)=>{showLink=on;}} /></div>
          </div>
          {#if !capabilities?.library}<p class="note">{$_('games_ws.library_needs_addon')}</p>
          {:else if steamLibrary.state==='loading'}<p class="note" role="status">{$_('gpick.library_loading')}</p>
          {:else if steamLibrary.state==='hidden'}<p class="note">{$_('gpick.library_hidden')}</p><button type="button" class="w-btn go" onclick={()=>steamLibrary.load(client,saved!.steamId)}>{$_('games_ws.retry')}</button>
          {:else if steamLibrary.state==='failed'}<p class="note">{$_('gpick.library_failed')}</p><button type="button" class="w-btn go" onclick={()=>steamLibrary.load(client,saved!.steamId)}>{$_('games_ws.retry')}</button>{/if}
        {:else}
          <button type="button" class="steam" onclick={startLink} disabled={busy || !capabilities?.linking || dirty}><img src="/steam-sign-in.png" alt={$_('games_ws.steam_sign_in_alt')} width="180" height="35" /></button>
          {#if !capabilities?.linking}<p class="note">{$_('games_ws.steam_not_ready')}</p>
          {#if $currentUser?.highestRole === 'owner' || $currentUser?.highestRole === 'admin'}<p class="note">{$_('games_ws.enable_steam_hint')}</p><button type="button" class="w-btn go" onclick={async () => { if (dirty && !(await confirmAction({ ...splitQuestion($_('games_ws.discard_before_settings')), confirm: $_('common.discard'), cancel: $_('common.cancel'), danger: true }))) return; onclose(); window.dispatchEvent(new CustomEvent('wabi:open-settings',{detail:{tab:'addons'}})); }}>{$_('games_ws.set_up_steam')}</button>{/if}{/if}
        {/if}
        {#if flow}
          <div class="handoff"><h4>{$_('games_ws.finish_browser')}</h4><p class="note">{$_('games_ws.finish_browser_desc')}</p>
            <a class="w-btn go" href={safeAuthorizeUrl(flow.authorizeUrl)} target="_blank" rel="noopener noreferrer">{$_('games_ws.continue_steam')}</a>
            <label class="entry"><span class="w-label">{$_('games_ws.connection_code')}</span><input class="w-field w-mono" autocomplete="off" spellcheck="false" bind:value={receipt} placeholder={$_('games_ws.connection_code_ph')} /></label>
            <button type="button" class="w-btn w-btn--primary go" disabled={busy || !receipt.trim()} onclick={finishLink}>{$_('games_ws.finish_connecting')}</button>
          </div>
        {/if}
        <p class="note">{$_('games_ws.steam_limits')}</p>
      </div>
      {#if library.length}
        <div class="part">
          <div class="w-field"><Icon name="search" /><input type="search" bind:value={search} aria-label={$_('games_ws.search_label')} placeholder={$_('games_ws.search_ph')} /></div>
          <div class="list">{#each filtered as game (game.key)}{@const has=taken.has(game.key)}{@const hours=playedFor(game.minutes,$_)}<div class="pick"><span>{game.title}{#if hours}<small>{hours}</small>{/if}</span>{#if has}<span class="seen"><Icon name="check" size={14} />{$_('games_ws.on_board')}</span>{:else}<button type="button" class="w-btn w-btn--sm w-btn--quiet" disabled={busy || draft.length>=64} onclick={()=>add(game)}>{$_('games_ws.add_privately')}</button>{/if}</div>{/each}</div>
          <p class="note">{$_('games_ws.library_limit')}</p>
        </div>
      {/if}
    {:else}
      <div class="part"><h3>{$_('games_ws.find_common_title')}</h3><p class="note">{$_('games_ws.find_common_desc')}</p>
        <div class="entry"><span class="w-label">{$_('games_ws.conversation_label')}</span><Select ariaLabel={$_('games_ws.conversation_label')} options={rooms} value={channel} placeholder={$_('games_ws.choose_conversation')} disabled={busy} onchange={(value)=>{channel=value;void loadMembers();}} /></div>
        {#if members.length}
          <fieldset disabled={busy}><legend class="w-label">{$_('games_ws.members_legend')}<span class="w-count">{chosen.length}</span></legend>
            <div class="people">{#each members as member (member.id)}<label class="w-choice"><input class="w-check" type="checkbox" value={member.id} bind:group={chosen} onchange={()=>{matches=null;}} disabled={member.id===request.owner || (chosen.length>=12 && !chosen.includes(member.id))} /><span>{member.name}{member.id===request.owner?$_('games_ws.you'):''}</span></label>{/each}</div>
          </fieldset>
        {/if}
        <button type="button" class="w-btn w-btn--primary go" onclick={compare} disabled={busy || !channel || chosen.length<2}>{$_('games_ws.compare')}</button>
      </div>
      {#if matches}<div class="part" aria-live="polite"><h4>{matches.length?$_('games_ws.games_in_common', { values: { count: matches.length } }):$_('games_ws.no_common')}</h4><p class="note">{$_('games_ws.results_expire')}</p>
        <div class="list">{#each matches as game (game.key)}<div class="pick"><span>{game.title}</span><button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={()=>copy($_('games_ws.suggestion', { values: { title: game.title, link: steamStoreUrl(game.key)||game.key } }))}>{$_('games_ws.copy_suggestion')}</button></div>{/each}</div></div>{/if}
    {/if}
    {#if own && saved && dirty}<div class="save"><span>{$_('games_ws.unsaved')}</span><button type="button" class="w-btn w-btn--quiet" onclick={()=>{apply(saved!);error='';notice=$_('games_ws.changes_discarded');}} disabled={busy}>{$_('games_ws.discard')}</button><button type="button" class="w-btn w-btn--primary" onclick={save} disabled={busy} aria-busy={busy}>{busy?$_('games_ws.working'):$_('games_ws.save_changes')}</button></div>{/if}
  </section>
</BaseModal>

<style>
  .games,
  .part,
  .handoff,
  .edit {
    display: grid;
    gap: 16px;
    min-width: 0;
  }
  .games {
    gap: 20px;
    container-type: inline-size;
    color: var(--w-text);
  }
  :is(h3, h4, p, fieldset) {
    margin: 0;
  }
  fieldset {
    min-width: 0;
    padding: 0;
    border: 0;
  }
  nav {
    display: flex;
    gap: 20px;
    overflow-x: auto;
    border-bottom: var(--w-bw) solid var(--w-line);
  }
  nav::-webkit-scrollbar {
    display: none;
  }
  nav button {
    flex: none;
    height: 36px;
    padding: 0;
    border: 0;
    border-bottom: 2px solid transparent;
    background: none;
    color: var(--w-mute);
    font: var(--w-t-label);
    cursor: pointer;
  }
  nav button:hover,
  nav button[aria-current] {
    color: var(--w-text);
  }
  nav button[aria-current] {
    border-bottom-color: var(--w-sig);
  }
  h3 {
    display: flex;
    align-items: baseline;
    gap: 8px;
    font: var(--w-t-heading);
  }
  h4 {
    font: var(--w-t-label);
  }
  .note,
  .what p,
  .seen {
    color: var(--w-mute);
    font: var(--w-t-caption);
  }
  .note {
    max-width: 68ch;
  }
  .entry {
    display: grid;
    align-content: start;
    gap: 6px;
    min-width: 0;
  }
  .code summary {
    width: fit-content;
    color: var(--w-mute);
    font: var(--w-t-caption);
    cursor: pointer;
  }
  .code summary:hover {
    color: var(--w-text);
  }
  .code .add {
    margin-top: 12px;
  }
  .add {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.4fr) auto;
    align-items: end;
    gap: 12px;
  }
  .rule {
    display: flex;
    align-items: center;
    gap: 4px 12px;
    padding-bottom: 8px;
    border-bottom: var(--w-bw) solid var(--w-line);
  }
  .rule .note {
    flex: 1;
    max-width: none;
  }
  .rule + .list {
    margin-top: -20px;
  }
  .game,
  .pick {
    border-bottom: var(--w-bw) solid var(--w-line);
  }
  .row {
    display: flex;
    align-items: center;
    gap: 12px;
    min-height: 56px;
  }
  .cover {
    position: relative;
    flex: none;
    width: 32px;
    height: 48px;
    overflow: hidden;
    border-radius: var(--radius-sm);
  }
  .what {
    flex: 1;
    min-width: 0;
  }
  .what > * {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .marks,
  .seen,
  .acts {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .marks {
    flex: none;
    gap: 12px;
  }
  .seen--key {
    min-height: 32px;
    padding: 0 6px;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    cursor: pointer;
  }
  .seen--key:hover {
    background: var(--w-raise);
    color: var(--w-text);
  }
  .pick small {
    margin-left: 8px;
    color: var(--w-mute);
    font: var(--w-t-caption);
  }
  .fav {
    display: inline-flex;
    color: var(--w-sig);
  }
  .turn :global(svg) {
    transition: rotate var(--w-dur-1) var(--w-ease);
  }
  .turn[aria-expanded='true'] :global(svg) {
    rotate: 180deg;
  }
  .said {
    padding: 0 0 12px 44px;
    color: var(--w-text);
    font: var(--w-t-small);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .edit {
    padding: 4px 0 12px 44px;
  }
  .pair {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
  }
  .acts {
    flex-wrap: wrap;
    padding: 0 0 12px 44px;
  }
  .last {
    margin-left: auto;
  }
  .go {
    justify-self: start;
  }
  .steam {
    justify-self: start;
    padding: 0;
    border: 0;
    border-radius: var(--radius-sm);
    background: none;
    cursor: pointer;
  }
  .steam img {
    display: block;
  }
  .steam:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .handoff {
    padding: 16px;
    border: var(--w-bw) solid var(--w-line);
    border-radius: var(--radius-md);
  }
  .pick {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    min-height: 40px;
    font: var(--w-t-label);
    overflow-wrap: anywhere;
  }
  legend {
    display: flex;
    gap: 8px;
    padding: 0 0 6px;
  }
  .people {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
    column-gap: 16px;
  }
  .save {
    position: sticky;
    bottom: -28px; /* over the dialog body's own inset */
    z-index: 1;
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0 calc(-1 * var(--w-dialog-px)) -28px;
    padding: 12px var(--w-dialog-px);
    border-top: var(--w-bw) solid var(--w-line);
    background: var(--w-bg);
  }
  .save span {
    flex: 1;
    color: var(--w-mute);
    font: var(--w-t-label);
  }
  @container (max-width: 560px) {
    nav {
      gap: 16px;
    }
    .rule {
      flex-wrap: wrap;
    }
    .rule .note {
      flex-basis: 100%;
      order: 1;
    }
    .rule h3 {
      flex: 1;
    }
    .add,
    .pair {
      grid-template-columns: minmax(0, 1fr);
    }
    .add .w-btn {
      justify-self: start;
    }
    .row {
      flex-wrap: wrap;
      row-gap: 0;
      padding: 10px 0;
    }
    .marks {
      flex-basis: 100%;
      order: 1;
      flex-wrap: wrap;
      padding: 6px 0 0 44px;
    }
    .save span {
      flex: 1 1 100%;
    }
    .save {
      flex-wrap: wrap;
    }
    .save .w-btn {
      flex: 1;
    }
    .said,
    .edit,
    .acts {
      padding-left: 0;
    }
  }
</style>
