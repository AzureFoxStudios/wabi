<script lang="ts">
	/**
	 * What the … of an AI or a bot opens, under its row: its name, what it may do in which channel, who
	 * is signed in and the invite. A member's own AI is paused here too, a bot gets a new key and an
	 * address is tried out and renewed. The server decides everything; what is shown as saved is what it
	 * lists afterwards.
	 */
	import { tick, untrack } from 'svelte';
	import { _, currentLocale } from '$lib/i18n';
	import { aiAppName, forSmallModel, madeElsewhere, moveAiConnection, reachableFromTheWeb, serverSetupLine, setupLine, whyNot, type AiSetupText } from '$lib/aiConnections';
	import { renameAi, type Ai } from '$lib/aiList';
	import { isMore, loadBotRooms, saveBotRooms, type BotRoomAccess, type BotRoomDeps, type BotRoomFailure, type BotRoomReason } from '$lib/botRoomAccess';
	import { botRoomLabel, botRoomList, plannedChanges, type BotRoomChoices } from '$lib/botRoomList';
	import { isLiveRoom } from '$lib/channelTypes';
	import { copyToClipboard } from '$lib/clipboard';
	import { promptPassword } from '$lib/confirm';
	import { mediaUrl } from '$lib/mediaUrl';
	import { closedRooms, isHere, newAddress, newKey, setPicture, tryAddress, type ClosedRooms, type JustMade, type Place } from '$lib/ordinaryBots';
	import { uploadProfilePictureFile } from '$lib/profilePictureUpload';
	import { channels, currentUser, serverMembers } from '$lib/socket';
	import { isCurrentTailcatProxy } from '$lib/tailcatConnection';
	import BotRoomList from '../BotRoomList.svelte';
	import BotKey from './BotKey.svelte';
	import PickPicture from './PickPicture.svelte';

	let { ai, deps, work, fresh = null, onfresh, onlook, onchanged, onpause, unsaved = $bindable(false) }: {
		ai: Ai;
		deps: BotRoomDeps;
		work: () => Place;
		/** Just made: what is shown only now, and what was chosen and not saved. */
		fresh?: JustMade | null;
		/** There is a new key or a new address to show. */
		onfresh: (made: Pick<JustMade, 'key' | 'replaced' | 'address'>) => void;
		/** Read the list again without a word. */
		onlook: () => void;
		onchanged: () => Promise<void>;
		onpause: (pause: boolean) => void;
		/** The owner would lose something by closing this. */
		unsaved?: boolean;
	} = $props();

	const uid = $props.id();
	let name = $state(untrack(() => ai.name));
	/** What the server says is saved; null while that is not known, and then no choices are shown. */
	let access = $state.raw<BotRoomAccess | null>(null);
	/** For a bot: which channels are for staff. Null while nobody knows; the server refuses them then. */
	let closed = $state.raw<ClosedRooms | null>(null);
	let choices = $state.raw<BotRoomChoices>({});
	let problem = $state<BotRoomReason | 'unread' | null>(null);
	let failed = $state.raw<BotRoomFailure[]>([]);
	let saving = $state(false), copied = $state('');
	let note = $state<{ text: string; error: boolean } | null>(null);
	let news = $state<HTMLElement | null>(null);

	const me = $derived($currentUser?.dbUserId ?? null);
	// What a bot has already stays in the list, so that it can be taken away. Staff may have given it a role.
	const all = $derived(botRoomList(ai.kind === 'key' ? $channels.filter((room) => !isLiveRoom(room) && closed?.get(room.id) !== 'staff') : $channels, access));
	// An AI of one Project reaches nothing else, whatever is chosen for it.
	const rooms = $derived(ai.project ? all.filter((room) => room.id === ai.project?.id) : all);
	const planned = $derived(plannedChanges(rooms, choices));
	const called = $derived(name.trim().replace(/^@/, ''));
	const renamed = $derived(called !== '' && called !== ai.name);
	$effect(() => { unsaved = planned.length > 0 || renamed; });

	/** A bot or an address: nobody signs in with it, and the owner gives it its picture. */
	const ordinary = $derived(ai.kind === 'key' || ai.kind === 'address');
	const face = $derived(mediaUrl($serverMembers.find((member) => member.dbUserId === ai.id)?.profilePicture));
	const keeper = $derived(ai.keeper);
	/** The pause this owner sets and lifts: the keeper's one for their own AI. */
	const paused = $derived(keeper ? (keeper.id === me ? keeper.pausedByKeeper : keeper.pausedByOwner) : false);
	const connection = $derived(ai.kind === 'server' || ai.kind === 'project' ? ai.connections[0] ?? null : null);
	/** Claude and ChatGPT open an address from their own servers, so they cannot follow to a private one. */
	const fromTheWeb = $derived(connection?.app === 'claude' || connection?.app === 'chatgpt');
	/** Where its invite leads, when that is not where the owner is and it could come here. */
	const away = $derived.by(() => {
		const here = work().origin;
		return connection && !isCurrentTailcatProxy() && (!fromTheWeb || reachableFromTheWeb(here)) ? madeElsewhere(connection.url, here) : null;
	});
	/** The invite is for an app with a small model in it. An AI of one Project has a list of its own. */
	let small = $state(false);
	const canBeSmall = $derived(connection?.app === 'other' && !ai.project);
	const invite = $derived.by(() => {
		if (!connection) return '';
		const { app } = connection, url = small && canBeSmall ? forSmallModel(connection.url) : connection.url;
		const [words, line] = ai.project
			? [$_(`pai.invite_${app}`, { values: { project: ai.project.name } }), setupLine(app, ai.project.name, url)]
			: [$_(`server_ai.invite_${app}`), serverSetupLine(app, url, ai.name)];
		return `${words}\n\n${line}\n\n${$_('pai.invite_allow')}`;
	});
	const label = (id: string) => { const room = all.find((entry) => entry.id === id); return room ? botRoomLabel(room, all, (key) => $_(key)) : id; };
	const day = (at: number) => new Date(at * 1000).toLocaleDateString($currentLocale || undefined, { dateStyle: 'medium' });

	async function load() {
		const mine = work();
		access = null; problem = null;
		const [result, gates] = await Promise.all([loadBotRooms({ ...mine, botUserId: ai.id }, deps), ai.kind === 'key' ? closedRooms(mine, deps) : null]);
		if (result.kind === 'stopped' || !mine.isCurrent()) return;
		closed = gates;
		if (result.kind === 'loaded') access = result.access;
		else problem = result.reason;
	}
	/** Only another AI: the table reads its rows again while this is open, and that changes nothing here. */
	const id = $derived(ai.id);
	$effect(() => { id; untrack(() => { if (ai.kind !== 'address') void load(); }); });

	/** The button that was pressed may be gone: keep the focus where the news is. */
	async function say(text: string, error = false) {
		note = { text, error };
		await tick();
		news?.focus();
	}

	async function rename(event: SubmitEvent) {
		event.preventDefault();
		if (saving || !renamed) return;
		const mine = work(), wanted = called;
		saving = true; note = null;
		await deps.refresh(mine.origin).catch(() => false);
		const answer = await renameAi({ server: mine.origin, token: deps.token(mine.origin) ?? '' }, ai.id, wanted);
		if (!mine.isCurrent()) return;
		await onchanged();
		saving = false;
		if (answer.outcome === 'done') { name = wanted; await say($_('ai_list.renamed', { values: { name: wanted } })); }
		else await say(answer.outcome === 'unsure' ? $_('member_ai.unsure') : answer.reason ?? $_('member_ai.failed'), true);
	}

	async function saveRooms() {
		if (saving || !planned.length) return;
		const mine = work(), changes = planned, more = changes.some((change) => isMore(change.to, change.from));
		let wrong = '';
		note = null; failed = [];
		for (;;) {
			const password = more ? await promptPassword({ title: $_('ai_list.more_title', { values: { ai: ai.shown } }), body: wrong || $_('ai_list.more_body'), label: $_('bot_rooms.password'), confirm: $_('bot_rooms.save'), cancel: $_('common.cancel') }) : '';
			if (password === null || !mine.isCurrent()) return;
			saving = true;
			const result = await saveBotRooms({ ...mine, botUserId: ai.id, changes, password }, deps);
			if (result.kind === 'stopped' || !mine.isCurrent()) return;
			saving = false;
			if (result.kind === 'notSent') {
				wrong = result.wait ?? $_(`bot_rooms.ns_${result.reason}`);
				if (result.reason === 'password' || result.wait) continue;
				return say(wrong, true);
			}
			choices = {};
			access = result.kind === 'done' ? result.access : null;
			if (result.kind === 'unread') problem = 'unread';
			else failed = result.failed;
			await onchanged();
			if (result.kind === 'done' && !failed.length) return say($_('bot_rooms.saved'));
			await tick();
			return news?.focus();
		}
	}

	const text = (): AiSetupText => ({ password: $_('bot_rooms.ns_password'), signIn: $_('bot_rooms.ns_signIn'), setup: $_('member_ai.failed') });

	/** Asks for the password until it is right, does it once, and says what came of it. */
	async function withPassword(question: { title: string; body: string; confirm: string }, done: string, doIt: (mine: Place, password: string, words: AiSetupText) => Promise<void>) {
		const mine = work(), words = text();
		let wrong = '';
		note = null; failed = [];
		for (;;) {
			const password = await promptPassword({ ...question, body: wrong || question.body, label: $_('bot_rooms.password'), cancel: $_('common.cancel') });
			if (!password || !mine.isCurrent()) return;
			saving = true;
			wrong = await doIt(mine, password, words).then(() => '', (cause) => whyNot(cause, $_('member_ai.unsure')));
			if (!mine.isCurrent()) return;
			saving = false;
			if (wrong === words.password) continue;
			await onchanged();
			return say(wrong || done, Boolean(wrong));
		}
	}

	/** The server has another address now: the same AI goes there and gets a new invite. */
	async function move() {
		if (saving || !connection || !away) return;
		const { id } = connection, values = { ai: ai.shown, ...away };
		await withPassword({ title: $_('ai_list.move_title', { values }), body: $_('ai_list.move_body', { values }), confirm: $_('ai_list.move_confirm') }, $_('ai_list.moved', { values }),
			async (mine, password, words) => { await moveAiConnection({ id, origin: mine.origin, password }, deps, words); });
	}

	/** A new key for a bot, or a new address: what was there before is dead at once. */
	async function renew() {
		if (saving) return;
		const { id, kind, keyMadeAt: replaced } = ai, what = kind === 'address' ? 'new_address' : 'new_key', values = { name: ai.shown };
		await withPassword({ title: $_(`bots.${what}_title`, { values }), body: $_(`bots.${what}_body`), confirm: $_(`bots.${what}`) }, $_(`bots.${what}_done`, { values }), async (mine, password, words) => {
			const made = kind === 'address' ? { address: await newAddress(mine, id, password, deps, words) } : { key: await newKey(mine, id, password, deps, words), replaced };
			if (mine.isCurrent()) onfresh(made);
		});
	}

	async function withoutPassword(done: string, doIt: (mine: Place) => Promise<void>) {
		if (saving) return;
		const mine = work();
		saving = true; note = null; failed = [];
		const wrong = await doIt(mine).then(() => '', (cause) => whyNot(cause, $_('member_ai.unsure')));
		if (!mine.isCurrent()) return;
		saving = false;
		await say(wrong || done, Boolean(wrong));
	}
	const tryIt = () => withoutPassword($_('bots.tried', { values: { room: ai.posts?.name ?? '' } }), (mine) => tryAddress(mine, ai.id, deps, text()));
	const changePicture = (file: File) => withoutPassword($_('bots.picture_changed'), async (mine) => {
		const sent = await uploadProfilePictureFile(file);
		if (mine.isCurrent()) await setPicture(mine, ai.id, sent, deps, text());
	});

	async function copy(text: string) {
		try { await copyToClipboard(text); copied = text; }
		catch { await say($_('pai.err_copy'), true); }
	}
</script>

{#snippet missing(list: BotRoomFailure[])}
	<ul>{#each list as room (room.id)}<li>{label(room.id)}: {$_(`bot_rooms.r_${room.reason}`)}</li>{/each}</ul>
{/snippet}

{#snippet address()}
	{#if connection}
		{#if fromTheWeb && !reachableFromTheWeb(connection.url)}<p class="sc-note is-warning">{$_('pai.private_address', { values: { app: aiAppName(connection.app) } })}</p>{/if}
		{#if canBeSmall}
			<label class="small"><input type="checkbox" class="w-check" bind:checked={small} aria-describedby="{uid}-small" />{$_('pai.small')}</label>
			<p id="{uid}-small" class="small-hint">{$_('pai.small_hint')}</p>
		{/if}
		<pre>{invite}</pre>
		<div class="line"><button type="button" class="w-btn" class:w-btn--primary={!ai.people.length && !away} onclick={() => void copy(invite)}>{copied === invite ? $_('pai.copied') : $_('pai.copy')}</button><span>{$_('pai.safe')}</span></div>
	{/if}
{/snippet}

{#snippet copyable(what: string, label: string)}
	<pre>{what}</pre>
	<div class="line"><button type="button" class="w-btn" onclick={() => void copy(what)}>{copied === what ? $_('pai.copied') : label}</button></div>
{/snippet}

<div class="settings" role="group" aria-label={$_('ai_list.settings_of', { values: { ai: ai.shown } })} aria-busy={saving}>
	<div class="news" tabindex="-1" bind:this={news}>
		{#if note}<p class:problem={note.error} role={note.error ? 'alert' : 'status'}>{note.text}</p>{/if}
		{#if failed.length}<div class="problem" role="alert"><p>{$_('bot_rooms.not_changed')}</p>{@render missing(failed)}</div>{/if}
	</div>
	{#if fresh}
		{#if fresh.pictureMissed}<p class="problem" role="alert">{$_('bots.picture_missed')}</p>{/if}
		{#if fresh.missed === null}<p class="problem" role="alert">{$_(ordinary ? 'bots.rooms_not_sent' : 'server_ai.rooms_not_sent')}</p>
		{:else if fresh.missed.length}<div class="problem" role="alert"><p>{$_(ordinary ? 'bots.not_added' : 'server_ai.not_added')}</p>{@render missing(fresh.missed)}</div>{/if}
		{#if fresh.humanLeftOut && !note}<p role="status">{$_('server_ai.human_left_out')}</p>{/if}
	{/if}

	{#if fresh?.key}{#key fresh.key}<BotKey key={fresh.key} name={ai.name} server={work().origin} here={isHere(ai, fresh)} {onlook} />{/key}{/if}
	{#if fresh?.address}
		<section>
			<h3 class="part">{$_('bots.address_ready')}</h3>
			<p>{$_('bots.address_secret', { values: { room: ai.posts?.name ?? '' } })}</p>
			{@render copyable(fresh.address.address, $_('bots.copy_address'))}
			<p>{$_('bots.github_hint')}</p>
			{@render copyable(fresh.address.github, $_('bots.copy_github'))}
		</section>
	{/if}

	{#if ai.computer}<p>{$_('ai_list.computer_hint')}</p>{/if}

	{#if away}
		<section>
			<p>{$_('ai_list.away', { values: { ai: ai.shown, ...away } })}</p>
			<div class="line"><button type="button" class="w-btn" disabled={saving} onclick={() => void move()}>{$_('ai_list.move', { values: away })}</button></div>
		</section>
	{/if}

	{#if connection && !ai.people.length}
		<section><h3 class="part">{$_('ai_list.invite')}</h3><p>{$_('ai_list.invite_send')}</p>{@render address()}</section>
	{/if}

	<section>
		<h3 class="part" id="{uid}-name">{$_('ai_list.name')}</h3>
		<form class="line" onsubmit={rename}>
			<input class="w-field" bind:value={name} maxlength="32" autocomplete="off" autocapitalize="none" spellcheck="false" aria-labelledby="{uid}-name" aria-describedby={ai.computer ? undefined : `${uid}-called`} disabled={saving} />
			{#if renamed}<button type="submit" class="w-btn w-btn--primary" disabled={saving}>{$_('ai_list.rename')}</button>{/if}
		</form>
		{#if ordinary}<PickPicture shown={face} name={ai.name} disabled={saving} onpick={(file) => void changePicture(file)} />{/if}
		{#if ai.kind === 'address'}<p id="{uid}-called">{$_('bots.nobody_calls')}</p>
		{:else if !ai.computer}<p id="{uid}-called">{$_('ai_list.name_hint', { values: { name: called || ai.name } })}{#if ai.firstName || renamed}{' '}{$_('ai_list.name_both', { values: { name: ai.firstName ?? ai.name } })}{/if}</p>{/if}
	</section>

	{#if ai.kind === 'address'}
		<section>
			<h3 class="part">{$_('bots.one_channel')}</h3>
			<p>{ai.posts ? $_('bots.posts_in', { values: { room: ai.posts.name } }) : $_('bots.posts_nowhere')}</p>
			<div class="line">
				{#if ai.posts}<button type="button" class="w-btn" disabled={saving} onclick={() => void tryIt()}>{$_('bots.try')}</button>{/if}
				<button type="button" class="w-btn" disabled={saving} onclick={() => void renew()}>{$_('bots.new_address')}…</button>
			</div>
		</section>
	{:else}
	<section>
		<h3 class="part">{$_('ai_list.rooms')}</h3>
		{#if ai.kind === 'key'}{#if !fresh?.key}<p>{$_('bots.hears')}</p>{/if}
		{:else if ai.project}<p>{$_('ai_list.only_project')}</p>{:else if keeper}<p>{keeper.id === me ? $_('ai_list.only_you') : $_('ai_list.only_member', { values: { name: keeper.name ?? $_('member_ai.gone', { values: { id: keeper.id } }) } })}</p>{/if}
		{#if problem}
			<div class="problem" role="alert"><p>{problem === 'unread' ? $_('bot_rooms.unread') : `${$_('bot_rooms.load_failed')} ${$_(`bot_rooms.r_${problem}`)}`}</p><button type="button" class="w-btn" onclick={() => void load()}>{$_('bot_rooms.load_again')}</button></div>
		{:else if !access}
			<p role="status">{$_('bot_rooms.loading')}</p>
		{:else}
			<BotRoomList {rooms} {choices} onchoose={(next) => { choices = next; note = null; failed = []; }} label={$_('ai_list.rooms')} ofAMember={ai.kind === 'member'} disabled={saving} />
			{#if access.privateChatCount && !ai.project}<p>{$_('ai_list.private_chats', { values: { count: access.privateChatCount } })}</p>{/if}
			{#if planned.length}
				<div class="line save">
					<button type="button" class="w-btn w-btn--primary" disabled={saving} onclick={() => void saveRooms()}>{saving ? $_('bot_rooms.saving') : $_('ai_list.save_rooms', { values: { count: planned.length } })}</button>
					<button type="button" class="w-btn w-btn--quiet" disabled={saving} onclick={() => (choices = {})}>{$_('ai_list.undo')}</button>
				</div>
			{/if}
		{/if}
	</section>
	{/if}

	{#if ai.people.length}
		<section>
			<h3 class="part">{$_('ai_list.signed_in')}</h3>
			<ul class="people">{#each ai.people as person, at (at)}<li>{$_('ai_list.person', { values: { name: person.name ?? '?', app: person.app, date: day(person.since) } })}</li>{/each}</ul>
			{#if connection}<details><summary>{$_('ai_list.invite_more')}</summary><div class="folded">{@render address()}</div></details>{/if}
		</section>
	{/if}

	{#if ai.kind === 'key'}
		<section>
			<h3 class="part">{$_('bots.key_part')}</h3>
			<p>{$_('bots.key_lost')}</p>
			<div class="line"><button type="button" class="w-btn" disabled={saving} onclick={() => void renew()}>{$_('bots.new_key')}…</button></div>
		</section>
	{/if}

	{#if keeper}
		<div class="line"><button type="button" class="w-btn" onclick={() => onpause(!paused)}>{$_(paused ? 'member_ai.resume' : 'member_ai.pause')}</button><span>{$_('ai_list.pause_hint')}</span></div>
	{/if}
</div>

<style>
	.settings, section, .folded { display: grid; grid-template-columns: minmax(0, 1fr); min-width: 0; }
	.settings { gap: 22px; margin-bottom: 18px; padding: 18px 20px 20px; border-radius: var(--radius-md); background: var(--w-lift); }
	section, .folded { gap: 8px; }
	/* The table's own heading stays the largest one. The class is needed: the build writes the rule for
	   headings of a panel a second time with :-webkit-any(), which weighs as much as a class. */
	.settings section h3.part { margin: 0; color: var(--w-text); font: var(--w-t-label); }
	p, li, .line span { margin: 0; color: var(--w-mute); font: var(--w-t-small); overflow-wrap: anywhere; text-wrap: pretty; }
	.line { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
	.line .w-field { flex: 0 1 18rem; min-width: 0; }
	.save { margin-top: 6px; }
	.small { display: flex; align-items: flex-start; gap: 10px; width: fit-content; max-width: 100%; color: var(--w-text); font: var(--w-t-small); cursor: pointer; }
	.small-hint { padding-inline-start: 26px; }
	.news { outline: none; }
	.news:not(:has(p)) { display: none; }
	.problem, .problem :is(p, li) { color: var(--w-danger); }
	.problem { display: grid; gap: 6px; justify-items: start; }
	ul { margin: 0; padding-inline-start: 18px; }
	.people { padding: 0; list-style: none; }
	summary { width: fit-content; color: var(--w-mute); font: var(--w-t-small); cursor: pointer; }
	summary:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	.folded { padding-top: 10px; }
	/* The invite is copied whole, so one click takes all of it. */
	pre { margin: 0; padding: 12px 14px; border: var(--w-bw) solid var(--w-line); border-radius: var(--radius-md); background: var(--w-sink); color: var(--w-text); font: var(--w-t-small); white-space: pre-wrap; overflow-wrap: anywhere; user-select: all; }
	@media (max-width: 640px) {
		.settings { padding: 14px 12px 16px; }
		.line > button, .small { min-height: 44px; }
		.small { align-items: center; }
		.line .w-field { flex: 1 1 100%; }
		summary { padding: 12px 0; }
	}
</style>
