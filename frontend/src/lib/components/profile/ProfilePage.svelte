<!--
	The full profile (docs/features/PROFILE_DESIGNS.md): the top picture, the identity card, and the blocks
	somebody put on their page. UserPopoutImpl owns the window around it and hands in the parts that the small
	card shows as well: portrait, name lines, actions, facts and what only the visitor sees.

	The owner edits in place. The draft lives here until it is saved; nothing is published while typing. The
	games have a draft of their own (games/picks.ts), because the game board keeps them; one button saves both.
-->
<script lang="ts">
	import { onDestroy, onMount, tick, untrack, type Snippet } from 'svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import type { IconName } from '$lib/components/ui/icons';
	import Notice from '$lib/components/ui/Notice.svelte';
	import ProfileMedia from '$lib/components/ProfileMedia.svelte';
	import { confirmAction } from '$lib/confirm';
	import { ownGameClient } from '$lib/games/client';
	import { board } from '$lib/games/model';
	import { gamesDialog } from '$lib/games/navigation';
	import { loadPicks, picksChanged, rebase, savePicks, type PicksDraft } from '$lib/games/picks';
	import { steamLibrary } from '$lib/games/steamLibrary.svelte';
	import { _ } from '$lib/i18n';
	import { mediaUrl } from '$lib/mediaUrl';
	import { profileDecorationsVisible, profileMotionAllowed } from '$lib/profileAppearance';
	import { loadProfilePage, saveProfilePage } from '$lib/profilePage/client';
	import {
		BLOCK_TYPES, hasContent, moveBlock, newBlock, newPage, PAGE_LIMITS, pageProblem, placeStickers, readHint, samePage, SINGLE_BLOCKS,
		type BlockType, type PageBlock, type PageProblem, type ProfilePage
	} from '$lib/profilePage/model';
	import { STARTERS, startPage, type Starter } from '$lib/profilePage/starters';
	import { wornTheme } from '$lib/profilePage/wear';
	import type { User } from '$lib/socket-types';
	import { themePreviewAttributes, themePreviewStyle } from '$lib/theme/themePicker';
	import BadgesBlock from './BadgesBlock.svelte';
	import BadgesEdit from './BadgesEdit.svelte';
	import GamePicks from './GamePicks.svelte';
	import GameShelf from './GameShelf.svelte';
	import ProfileBlock from './ProfileBlock.svelte';
	import ProfileBlockEdit from './ProfileBlockEdit.svelte';
	import ProfileLookEdit from './ProfileLookEdit.svelte';
	import ProfileScene from './ProfileScene.svelte';
	import '../../../styles/components/profile-page.css';

	let {
		user, name, own, editable, startEditing = false, plain = false, look = $bindable(''), dirty = $bindable(false), editing = $bindable(false),
		portrait, who, actions, facts, personal, onask
	}: {
		user: User; name: string; own: boolean;
		/** Your own page on an account that can have one. */
		editable: boolean;
		/** Open with the tools out. */
		startEditing?: boolean;
		/** The visitor asked to see it without the decoration. */
		plain?: boolean;
		/** The look to wear, for the window around this. */
		look?: string;
		dirty?: boolean;
		editing?: boolean;
		portrait: Snippet; who: Snippet<[string]>; actions: Snippet; /** False: the badges have a block of their own. */ facts: Snippet<[boolean]>; personal: Snippet;
		onask?: (game: string) => void;
	} = $props();

	const ICONS: Record<BlockType, IconName> = {
		about: 'user', now: 'pulse', top: 'listOrdered', games: 'gamepad', play: 'users', pictures: 'image', links: 'link', quote: 'quote', hello: 'chat', badges: 'star'
	};
	let saved = $state.raw<ProfilePage | null>(null);
	let draft = $state<ProfilePage>(newPage());
	let status = $state<'loading' | 'ready' | 'failed'>('loading');
	let preview = $state(false), busy = $state(false);
	let failure = $state<'' | 'conflict' | 'offline' | 'old' | 'other' | 'games' | 'proof'>('');
	/** The games went through and the rest did not. */
	let gamesSaved = $state(false);
	/** Null while the board loads; `picksFailed` when it did not. */
	let picks = $state<PicksDraft | null>(null), picksFailed = $state(false);
	let problem = $state<PageProblem | null>(null);
	let emptyShelf = $state(false);
	let width = $state(0), scrolled = $state(false);
	let body = $state<HTMLElement | null>(null);

	const id = $derived(user.dbUserId);
	const hint = $derived(readHint(user.profilePage));
	const rev = $derived(hint?.rev ?? (user.profilePage === null ? '' : undefined));
	const page = $derived(editing ? draft : saved);
	const tools = $derived(editing && !preview);
	const dressed = $derived(!plain && $profileDecorationsVisible);
	const theme = $derived(dressed ? wornTheme(status === 'loading' ? hint?.look : page?.look) : null);
	const frame = $derived(dressed ? (page?.frame ?? hint?.frame ?? 'none') : 'none');
	const stickers = $derived(dressed && page ? placeStickers(page.stickers, page.scatter) : []);
	const banner = $derived(dressed ? user.bannerUrl : '');
	const wide = $derived(width >= 700);
	const pageChanged = $derived(editing && !samePage(draft, saved ?? newPage()));
	const gamesChanged = $derived(editing && picks !== null && picksChanged(picks));
	const changed = $derived(pageChanged || gamesChanged);
	const badges = $derived(user.badges ?? []);
	const shown = $derived((page?.blocks ?? []).map((block, index) => ({ block, index })).filter(({ block }) => tools || (hasContent(block) && !(block.type === 'games' && emptyShelf && !own) && !(block.type === 'badges' && !badges.length && !block.achievements.length))));
	const main = $derived(wide ? shown.filter(({ block }) => !block.side) : shown);
	const side = $derived(wide ? shown.filter(({ block }) => block.side) : []);
	const badgesInBlock = $derived(shown.some(({ block }) => block.type === 'badges'));
	const addable = $derived(BLOCK_TYPES.filter((type) => (type !== 'badges' || steamLibrary.can?.badgesBlock === true) && (!SINGLE_BLOCKS.includes(type) || !draft.blocks.some((block) => block.type === type))));

	$effect(() => { look = theme?.id ?? ''; });
	$effect(() => { dirty = changed; });

	let ticket = 0;
	async function load() {
		const mine = ++ticket;
		if (!id) { saved = null; status = 'ready'; return; }
		status = saved ? 'ready' : 'loading';
		try {
			const loaded = await loadProfilePage(id, user.profilePage);
			if (mine !== ticket) return;
			saved = loaded;
			status = 'ready';
		} catch (error) {
			if (mine !== ticket) return;
			console.warn('[Profile] the page did not load:', error);
			status = 'failed';
		}
	}
	// A page changed somewhere else shows here at once, but never under somebody's hands.
	$effect(() => {
		void id; void rev;
		untrack(() => { if (!busy) void load(); });
	});

	const games = ownGameClient();
	onDestroy(() => games.dispose());
	async function readPicks() {
		picksFailed = false;
		try {
			const [loaded] = await Promise.all([loadPicks(games), steamLibrary.ask(games)]);
			if (!editing) return;
			picks = loaded;
			void steamLibrary.load(games, loaded.base.steamId);
		} catch (error) {
			if (editing) picksFailed = true;
			console.warn('[Profile] the games did not load:', error);
		}
	}
	/** The Games window was open over the page: a Steam account may be connected now, or a game be gone. */
	async function readBoardAgain() {
		if (!picks) return readPicks();
		try {
			const now = board(await games.request('/games/me'));
			if (!editing || !picks) return;
			picks = rebase($state.snapshot(picks), now);
			await steamLibrary.ask(games);
			void steamLibrary.load(games, now.steamId);
		} catch { /* Saving compares with the board again and says when that fails. */ }
	}
	onMount(() => {
		let open = false;
		return gamesDialog.subscribe((request) => {
			if (open && !request && editing) void readBoardAgain();
			open = Boolean(request);
		});
	});

	function begin(starter?: Starter | null) {
		draft = saved ? structuredClone(saved) : startPage(starter ?? null);
		preview = false; failure = ''; problem = null; gamesSaved = false; picks = null; editing = true;
		void readPicks();
		void tick().then(() => body?.scrollTo({ top: 0 }));
	}
	/** "Edit page" in the action row, which the window around this owns. */
	export function edit() { if (editable && !editing && status === 'ready') begin(null); }
	/** From the shelf: straight to picking games. */
	async function editGames() {
		if (!editable || editing || status !== 'ready') return;
		if (saved) begin(null); else { begin(null); draft.blocks = []; }
		if (!draft.blocks.some((block) => block.type === 'games')) draft.blocks.push(newBlock('games'));
		await tick(); await tick();
		body?.querySelector('.pp-block[data-type="games"]')?.scrollIntoView({ block: 'start' });
	}
	let opened = false;
	$effect(() => {
		if (!startEditing || opened || status !== 'ready' || !editable) return;
		opened = true;
		untrack(edit);
	});

	async function discard() {
		if (changed && !(await confirmAction({ title: $_('ppage.discard_title'), body: $_('ppage.discard_body'), confirm: $_('ppage.discard'), danger: true }))) return;
		editing = false; failure = ''; problem = null;
	}
	async function save(next: ProfilePage | null) {
		problem = next && pageProblem(next);
		if (problem) {
			preview = false;
			await tick();
			body?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
			return;
		}
		busy = true; failure = ''; gamesSaved = false;
		if (next && picks && picksChanged(picks)) {
			try {
				picks = await savePicks(games, $state.snapshot(picks));
				gamesSaved = true;
			} catch (error) {
				failure = 'games'; busy = false;
				console.warn('[Profile] the games were not saved:', error);
				return;
			}
		}
		if (next && !pageChanged) { busy = false; editing = false; return; }
		try {
			const kept = await saveProfilePage(next);
			if (next && !kept) { failure = 'old'; return; }
			saved = kept; status = 'ready'; editing = false;
			await tick();
			body?.scrollTo({ top: 0 });
		} catch (error) {
			const text = error instanceof Error ? error.message : '';
			failure = /changed somewhere else/.test(text) ? 'conflict' : /did not confirm the achievement/.test(text) ? 'proof' : /connect|confirmed/i.test(text) ? 'offline' : 'other';
			console.warn('[Profile] the page was not saved:', error);
		} finally { busy = false; }
	}
	async function takeNewer() {
		editing = false; failure = ''; saved = null;
		await load();
	}
	async function takeDown() {
		if (await confirmAction({ title: $_('ppage.remove_title'), body: $_('ppage.remove_body'), confirm: $_('ppage.remove'), danger: true })) await save(null);
	}

	/** Up and down go past the neighbor in the same column, which is not always the next one in the list. */
	async function shift(index: number, step: -1 | 1, key: HTMLElement) {
		const column = draft.blocks.map((block, at) => ({ block, at })).filter(({ block }) => !wide || block.side === draft.blocks[index].side);
		const to = column[column.findIndex(({ at }) => at === index) + step]?.at;
		if (to === undefined) return;
		draft.blocks = moveBlock(draft.blocks, index, to);
		await tick();
		key.focus();
		key.scrollIntoView({ block: 'nearest' });
	}
	async function add(type: BlockType) {
		draft.blocks.push(newBlock(type));
		await tick();
		const card = [...(body?.querySelectorAll<HTMLElement>('.pp-block') ?? [])].find((element) => element.dataset.index === String(draft.blocks.length - 1));
		card?.scrollIntoView({ block: 'nearest' });
		card?.querySelector<HTMLElement>('input, textarea')?.focus({ preventScroll: true });
	}

	onMount(() => {
		const guard = (event: BeforeUnloadEvent) => { if (changed) event.preventDefault(); };
		window.addEventListener('beforeunload', guard);
		return () => window.removeEventListener('beforeunload', guard);
	});
</script>

{#snippet card(block: PageBlock, index: number)}
	<section class="pp-card pp-block" data-type={block.type} data-index={index}>
		{#if tools}
			<div class="pp-tools">
				<Icon name={ICONS[block.type]} size={16} />
				<input type="text" maxlength={PAGE_LIMITS.title} bind:value={draft.blocks[index].title} aria-label={$_('ppage.block_title', { values: { block: $_(`ppage.type_${block.type}`) } })} placeholder={$_(`ppage.type_${block.type}`)} />
				<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('ppage.move_up')} title={$_('ppage.move_up')} onclick={(event) => shift(index, -1, event.currentTarget)}><Icon name="chevUp" size={16} /></button>
				<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('ppage.move_down')} title={$_('ppage.move_down')} onclick={(event) => shift(index, 1, event.currentTarget)}><Icon name="chevDown" size={16} /></button>
				{#if wide}<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('ppage.move_column')} title={$_('ppage.move_column')} onclick={() => (draft.blocks[index].side = !block.side)}><Icon name={block.side ? 'arrowLeft' : 'arrowRight'} size={16} /></button>{/if}
				<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('ppage.block_remove')} title={$_('ppage.block_remove')} onclick={() => draft.blocks.splice(index, 1)}><Icon name="trash" size={16} /></button>
			</div>
			{#if block.type === 'games'}
				{#if picks}<GamePicks bind:draft={picks} client={games} />
				{:else if picksFailed}<p class="pp-quiet">{$_('ppage.games_failed')} <button type="button" class="pp-link" onclick={readPicks}>{$_('ppage.retry')}</button></p>
				{:else}<div class="pp-shelf" aria-busy="true">{#each { length: 4 } as _, i (i)}<span class="pp-cover pp-cover--wait"></span>{/each}</div>{/if}
			{:else if block.type === 'badges'}
				<BadgesEdit bind:block={draft.blocks[index]} {badges} picks={picks?.picks ?? []} client={games} linked={Boolean(picks?.base.steamId)} />
			{:else}<ProfileBlockEdit bind:block={draft.blocks[index]} badLink={problem?.field === 'link' && problem.block === index ? problem.at : -1} />{/if}
		{:else if block.type === 'games'}
			{#if id}<GameShelf userId={id} {own} room={wide && !block.side ? 8 : 4} title={block.title} draft={editing ? picks?.picks ?? [] : null} {onask} onempty={(empty) => (emptyShelf = empty)} onedit={editable && !editing ? editGames : undefined} />{/if}
		{:else if block.type === 'badges'}
			<BadgesBlock {block} {badges} />
		{:else}
			<ProfileBlock {block} />
		{/if}
	</section>
{/snippet}

<ProfileScene {theme} moving={$profileMotionAllowed && dressed} />

<!-- Once the name has scrolled away, whose page this is, and a place for the close button to stand on. -->
<div class="pp-bar" class:pp-bar--on={scrolled} aria-hidden="true">
	{#if user.profilePicture}<ProfileMedia src={mediaUrl(user.profilePicture)} alt="" decorative />{/if}<span>{name}</span>
</div>

<div class="popout-body pp" class:pp--wide={wide} bind:this={body} bind:clientWidth={width} onscroll={(event) => (scrolled = event.currentTarget.scrollTop > 150)}>
	<div class="pp-top" data-top={banner ? 'banner' : theme ? 'scene' : 'plain'}>
		{#if banner}<ProfileMedia src={mediaUrl(banner)} alt="" decorative class="pp-top__pic" />{/if}
		{#each stickers as { sticker, x, y, turn, size }, i (i)}
			<span class="pp-sticker" aria-hidden="true" style:left="{x}%" style:top="{y}%" style:rotate="{turn}deg" style:font-size="{size}px">{sticker}</span>
		{/each}
	</div>

	<header class="pp-card pp-id">
		<span class="pp-portrait" data-frame={frame}>{@render portrait()}</span>
		<div class="pp-id__who">
			{@render who(page?.pronouns ?? hint?.pronouns ?? '')}
			{#if page?.headline.trim()}<p class="pp-headline">{page.headline}</p>{/if}
			{#if user.bio}<p class="pp-text pp-bio">{user.bio}</p>{/if}
		</div>
		{#if !editing}<div class="pp-id__acts">{@render actions()}</div>{/if}
	</header>

	{#if tools}<ProfileLookEdit bind:page={draft} />{/if}

	{#if editable && !editing && !saved && status === 'ready'}
		<section class="pp-card pp-start">
			<h4>{$_('ppage.start_title')}</h4>
			<p class="pp-quiet">{$_('ppage.start_text')}</p>
			<div class="pp-starters">
				{#each STARTERS as starter (starter.id)}
					{@const dress = wornTheme(starter.look)!}
					<button type="button" class="pp-starter theme-art" style={themePreviewStyle(dress)} {...themePreviewAttributes(dress)} onclick={() => begin(starter)}>
						<span class="pp-starter__stickers" aria-hidden="true">{starter.stickers.slice(0, 3).join(' ')}</span>
						<strong>{$_(`ppage.starter_${starter.id}`)}</strong>
						<small>{$_(`ppage.starter_${starter.id}_hint`)}</small>
					</button>
				{/each}
			</div>
			<button type="button" class="w-btn w-btn--sm" onclick={() => begin(null)}>{$_('ppage.start_blank')}</button>
		</section>
	{/if}

	{#if status === 'failed' && !editing}
		<Notice title={$_('ppage.load_failed')} text={$_('ppage.load_failed_text')} retryLabel={$_('ppage.retry')} onretry={load} />
	{/if}

	<div class="pp-cols">
		<div class="pp-col">
			{#each main as { block, index } (block)}{@render card(block, index)}{/each}
			{#if tools}
				<section class="pp-card pp-add" aria-label={$_('ppage.add')}>
					<h4>{$_('ppage.add')}</h4>
					{#if draft.blocks.length >= PAGE_LIMITS.blocks}
						<p class="pp-quiet">{$_('ppage.add_full', { values: { count: PAGE_LIMITS.blocks } })}</p>
					{:else}
						<div class="pp-add__kinds">
							{#each addable as type (type)}<button type="button" onclick={() => add(type)}><Icon name={ICONS[type]} size={16} /><span>{$_(`ppage.type_${type}`)}<small>{$_(`ppage.type_${type}_hint`)}</small></span></button>{/each}
						</div>
					{/if}
				</section>
			{:else if id && status === 'ready' && !page}
				<!-- Without a page, the games somebody shares on purpose still have their place. -->
				<section class="pp-card pp-block" data-type="games" hidden={emptyShelf}><GameShelf userId={id} {own} room={wide ? 8 : 4} {onask} onempty={(empty) => (emptyShelf = empty)} onedit={editable ? editGames : undefined} /></section>
			{:else if status === 'loading'}
				<section class="pp-card" aria-busy="true"><span class="pp-sr" role="status">{$_('ppage.loading')}</span><i class="w-skel" style:width="60%"></i><i class="w-skel" style:width="90%"></i><i class="w-skel" style:width="75%"></i></section>
			{/if}
		</div>
		<div class="pp-col pp-col--side">
			{#each side as { block, index } (block)}{@render card(block, index)}{/each}
			{#if !tools}
				<section class="pp-card pp-facts">{@render facts(!badgesInBlock)}</section>
				<section class="pp-card pp-personal">{@render personal()}</section>
			{/if}
		</div>
	</div>

	{#if editing}
		<div class="pp-save" role="group" aria-label={$_('ppage.editing')}>
			{#if failure}
				<Notice title={$_('ppage.save_failed')} text={[$_(`ppage.save_${failure}`), gamesSaved ? $_('ppage.save_games_kept') : ''].filter(Boolean).join(' ')} retryLabel={failure === 'conflict' ? $_('ppage.take_newer') : undefined} onretry={failure === 'conflict' ? takeNewer : undefined} />
			{:else if problem?.field === 'size'}
				<Notice title={$_('ppage.save_failed')} text={$_('ppage.too_big')} />
			{/if}
			<p role="status">{busy ? $_('ppage.saving') : changed ? $_('ppage.unsaved') : $_('ppage.nothing_changed')}</p>
			<button type="button" class="w-btn w-btn--sm w-btn--quiet" aria-pressed={preview} onclick={() => (preview = !preview)}><Icon name={preview ? 'pencil' : 'eye'} size={14} />{preview ? $_('ppage.keep_editing') : $_('ppage.preview')}</button>
			{#if saved}<button type="button" class="w-btn w-btn--sm w-btn--quiet" disabled={busy} onclick={takeDown}>{$_('ppage.remove')}</button>{/if}
			<button type="button" class="w-btn w-btn--sm" disabled={busy} onclick={discard}>{changed ? $_('ppage.discard') : $_('ppage.done')}</button>
			<button type="button" class="w-btn w-btn--sm w-btn--primary" disabled={busy || !changed} aria-busy={busy} onclick={() => save(draft)}>{$_('ppage.save')}</button>
		</div>
	{/if}
</div>
