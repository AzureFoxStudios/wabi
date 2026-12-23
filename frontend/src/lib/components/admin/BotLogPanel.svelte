<script lang="ts">
	/**
	 * Server Center › AI: what one bot did, newest first, for the owner. Read when it is opened; the
	 * server decides what a line says about a private chat (botLog.ts). Bots that are switched off
	 * are in the list too, because their log stays.
	 */
	import { onDestroy, onMount, untrack } from 'svelte';
	import { _, currentLocale } from '$lib/i18n';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { authSessionGeneration, getAuthToken, onAuthSessionCleared } from '$lib/authSession';
	import { loadBotLog, loadBots, LOG_MOST, LOG_STEP, type BotLog, type ServerBot } from '$lib/botLog';
	import type { MyAiLogLine } from '$lib/myAi';
	import { activeServerUrl } from '$lib/serverUrl';
	import { channels, currentUser, serverMembers } from '$lib/socket';

	const uid = $props.id();
	let open = $state(false);
	let bots = $state.raw<ServerBot[] | null>(null);
	let botId = $state<number | null>(null);
	let log = $state.raw<BotLog | null>(null);
	let limit = $state(LOG_STEP);
	let busy = $state(false);
	let problem = $state<'failed' | 'list_failed' | 'old' | null>(null);
	let ticket = 0;

	const isOwner = $derived($currentUser?.highestRole === 'owner');
	const me = $derived($currentUser?.dbUserId ?? null);
	const realm = $derived(JSON.stringify([$activeServerUrl, me, isOwner]));

	/** The server, account and choice this work belongs to, taken before anything is awaited. */
	function scope() {
		const mine = ++ticket, server = $activeServerUrl, before = realm, generation = authSessionGeneration(server);
		return { server, here: () => mine === ticket && before === realm && generation === authSessionGeneration(server) };
	}
	async function place(server: string) {
		await ensureFreshAccessToken(server).catch(() => undefined);
		return { server, token: getAuthToken(server) ?? '' };
	}
	async function loadList(): Promise<void> {
		const work = scope();
		busy = true; problem = null;
		const answer = await loadBots(await place(work.server));
		if (!work.here()) return;
		busy = false;
		if (answer.view === 'ready') bots = answer.data;
		else problem = answer.view === 'old' ? 'old' : 'list_failed';
	}
	async function loadLines(): Promise<void> {
		if (botId === null) return;
		const work = scope();
		busy = true; problem = null;
		const answer = await loadBotLog(await place(work.server), botId, limit);
		if (!work.here()) return;
		busy = false;
		if (answer.view === 'ready') log = answer.data;
		else problem = answer.view === 'old' ? 'old' : 'failed';
	}
	function clear(): void { ticket++; bots = null; botId = null; log = null; limit = LOG_STEP; busy = false; problem = null; }
	$effect(() => { realm; const shown = open && isOwner; untrack(() => { clear(); if (shown) void loadList(); }); });
	onMount(() => onAuthSessionCleared(clear));
	onDestroy(clear);

	function pick(value: string): void {
		ticket++;
		botId = Number(value) || null;
		log = null; limit = LOG_STEP; busy = false; problem = null;
		void loadLines();
	}
	function more(): void {
		limit = Math.min(limit + LOG_STEP, LOG_MOST);
		void loadLines();
	}
	function botName(bot: ServerBot): string {
		const name = bot.name ?? $_('bot_log.unnamed', { values: { id: bot.id } });
		return bot.off ? $_('bot_rooms.switched_off', { values: { name } }) : name;
	}
	const time = (micros: number) => new Date(micros / 1000).toLocaleString($currentLocale || undefined, { dateStyle: 'medium', timeStyle: 'short' });
	function where(line: MyAiLogLine): string {
		if (line.place) return $_(`my_ai.log_${line.place}`);
		if (!line.room) return '';
		const room = $channels.find((channel) => channel.id === line.room);
		return room ? `#${room.name}` : $_('bot_log.room_gone', { values: { id: line.room } });
	}
	function by(line: MyAiLogLine): string {
		if (line.by === null) return '';
		if (line.by === me) return $_('bot_log.by_you');
		const person = $serverMembers.find((member) => member.dbUserId === line.by);
		return person ? $_('bot_log.by', { values: { name: person.username } }) : '';
	}
</script>

{#if isOwner}
	<details class="bot-log" bind:open>
		<summary>
			<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
			<strong>{$_('bot_log.title')}</strong>
		</summary>
		{#if open}
			<div class="body" aria-busy={busy}>
				<p>{$_('bot_log.hint')} {#if log}{$_(log.namesPrivateChats ? 'bot_log.kept' : 'bot_log.masked')}{/if}</p>
				{#if bots?.length}
					<label class="field" for="{uid}-bot">{$_('bot_rooms.bot_label')}
						<select id="{uid}-bot" class="w-field" value={botId ?? ''} onchange={(event) => pick(event.currentTarget.value)}>
							<option value="">{$_('bot_rooms.choose_bot')}</option>
							{#each bots as bot (bot.id)}<option value={bot.id}>{botName(bot)}</option>{/each}
						</select>
					</label>
				{:else if bots}<p>{$_('bot_log.none')}</p>{/if}
				{#if log}
					{#if log.lines.length}
						<ol aria-label={$_('bot_log.title')}>
							{#each log.lines as line, index (index)}
								<li>
									<time datetime={new Date(line.at / 1000).toISOString()}>{time(line.at)}</time>
									<span>
										{$_(`my_ai.did_${line.key}`, { values: { event: line.other } })}{#if where(line)}{' · '}<bdi>{where(line)}</bdi>{/if}{#if by(line)}{' · '}<bdi>{by(line)}</bdi>{/if}
										{#if line.reason}<small>{line.reason}</small>{/if}
									</span>
								</li>
							{/each}
						</ol>
						{#if log.more}<button type="button" class="w-btn" disabled={busy} onclick={more}>{$_('bot_log.more')}</button>
						{:else if log.lines.length >= LOG_MOST}<p>{$_('bot_log.end', { values: { count: LOG_MOST } })}</p>{/if}
					{:else}<p>{$_('bot_log.empty')}</p>{/if}
				{/if}
				{#if problem}<p class="is-error" role="alert">{$_(`bot_log.${problem}`)}{#if problem !== 'old'} <button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={() => void (problem === 'list_failed' ? loadList() : loadLines())}>{$_('common.retry')}</button>{/if}</p>
				{:else if busy && !log}<p role="status">{$_('bot_log.loading')}</p>{/if}
			</div>
		{/if}
	</details>
{/if}

<style>
	.bot-log { border-top: var(--w-bw) solid var(--w-line); font: 400 calc(13.5px * var(--w-fs, 1))/1.5 var(--w-sans); color: var(--w-text); }
	summary { display: flex; align-items: center; gap: 10px; padding: 20px 0; cursor: pointer; list-style: none; }
	summary strong { font: 600 calc(16px * var(--w-fs, 1))/1.4 var(--w-sans); }
	summary::-webkit-details-marker { display: none; }
	summary:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	summary svg { flex: none; color: var(--w-mute); }
	details[open] > summary svg { transform: rotate(90deg); }
	.body { display: grid; justify-items: start; gap: 14px; min-width: 0; padding: 0 0 24px; }
	p { max-width: 68ch; margin: 0; color: var(--w-mute); overflow-wrap: anywhere; }
	p.is-error { color: var(--w-danger); }
	.field { display: grid; gap: 6px; width: min(100%, 30rem); font-weight: 600; }
	ol { width: 100%; margin: 0; padding: 0; list-style: none; border-block: var(--w-bw) solid var(--w-line); }
	li { display: grid; grid-template-columns: 11.5rem minmax(0, 1fr); gap: 2px 16px; padding: 8px 0; font: var(--w-t-small); }
	li + li { border-top: var(--w-bw) solid var(--w-line); }
	li span { min-width: 0; overflow-wrap: anywhere; }
	time, small { color: var(--w-mute); font: inherit; }
	small { display: block; }
	@media (max-width: 640px) {
		summary { padding: 16px 0; }
		li { grid-template-columns: minmax(0, 1fr); }
	}
</style>
