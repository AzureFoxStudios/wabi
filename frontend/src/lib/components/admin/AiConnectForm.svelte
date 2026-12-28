<script lang="ts">
	/**
	 * The + of the table of AIs: the owner picks the app, a name and what the AI may do in which
	 * room, and types their password once. What comes back is an invite to send; the table shows it.
	 */
	import { untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { AI_APPS, aiAppName, createServerAiConnection, type AiApp } from '$lib/aiConnections';
	import { freeName, type Ai } from '$lib/aiList';
	import type { BotRoomDeps, BotRoomFailure } from '$lib/botRoomAccess';
	import { botRoomList, chooseAll, plannedChanges, type BotRoomChoices } from '$lib/botRoomList';
	import { channels, serverMembers } from '$lib/socket';
	import { listedMembers } from '$lib/guestMemberVisibility';
	import { isCurrentTailcatProxy } from '$lib/tailcatConnection';
	import BotRoomList from '../BotRoomList.svelte';

	let { ais, deps, work, onmade, oncancel }: {
		ais: Ai[];
		deps: BotRoomDeps;
		/** The server and account this form belongs to. */
		work: () => { origin: string; isCurrent: () => boolean };
		/** `missed`: channels that were chosen and not saved. Null: none of them reached the server. */
		onmade: (botUserId: number, missed: BotRoomFailure[] | null, humanLeftOut: boolean) => void;
		oncancel: () => void;
	} = $props();

	const uid = $props.id();
	const APPS: AiApp[] = [...AI_APPS.map((entry) => entry.id), 'other'];
	const free = (wanted: AiApp) => freeName(wanted, ais, listedMembers($serverMembers).map((member) => member.username));

	let app = $state<AiApp>('claude');
	let name = $state(untrack(() => free('claude')));
	/** null: every room. The owner's own choice once they touch the list. */
	let picked = $state.raw<BotRoomChoices | null>(null);
	/** Spent on one step-up and never kept. */
	let password = $state('');
	let busy = $state(false), error = $state('');

	const offered = $derived(botRoomList($channels, null));
	const choices = $derived(picked ?? chooseAll(offered, 'answer'));
	const wanted = $derived(plannedChanges(offered, choices));

	function pick(next: AiApp) {
		if (name === free(app) || !name.trim()) name = free(next);
		app = next;
		error = '';
	}

	async function create(event: SubmitEvent) {
		event.preventDefault();
		const called = name.trim().replace(/^@/, '');
		if (busy || !password || !called) return;
		const spent = password, everything = picked === null, mine = work();
		password = ''; error = '';
		// Over the desktop app's private tunnel the address is this computer's own; no invite could use it.
		if (isCurrentTailcatProxy()) { error = $_('pai.err_tunnel'); return; }
		busy = true;
		try {
			const made = await createServerAiConnection({ ...mine, app, name: called, password: spent, rooms: wanted }, deps, { password: $_('pai.err_password'), signIn: $_('pai.err_signin'), setup: $_('pai.err_setup') });
			if (!mine.isCurrent()) return;
			const failed = made.rooms?.kind === 'done' ? made.rooms.failed : [];
			// With every channel chosen, human spaces are left out as expected and are no problem to report.
			const human = everything && failed.some((room) => room.reason === 'humanSpace');
			onmade(made.connection.botUserId ?? 0, made.rooms && made.rooms.kind !== 'done' ? null : failed.filter((room) => !everything || room.reason !== 'humanSpace'), human);
		} catch (cause) {
			if (mine.isCurrent()) error = cause instanceof Error ? cause.message : $_('pai.err_setup');
		} finally { busy = false; }
	}
</script>

<form onsubmit={create} aria-label={$_('ai_list.add')} aria-busy={busy}>
	<div class="apps" role="group" aria-label={$_('pai.which')}>
		{#each APPS as entry (entry)}<button type="button" class="w-btn" aria-pressed={app === entry} disabled={busy} onclick={() => pick(entry)}>{entry === 'other' ? $_('pai.other') : aiAppName(entry)}</button>{/each}
	</div>
	<label class="field"><span>{$_('ai_list.name')}</span><input class="w-field" bind:value={name} maxlength="32" autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="{uid}-name" disabled={busy} /></label>
	<p id="{uid}-name">{$_('ai_list.name_hint', { values: { name: name.trim().replace(/^@/, '') || free(app) } })}</p>
	<details>
		<summary>{picked === null ? $_('ai_list.all_rooms', { values: { count: offered.length } }) : $_('ai_list.some_rooms', { values: { count: wanted.length, all: offered.length } })} <span>{$_('ai_list.change')}</span></summary>
		<BotRoomList rooms={offered} {choices} onchoose={(next) => (picked = next)} label={$_('ai_list.rooms')} isNew disabled={busy} />
	</details>
	<p>{$_('server_ai.shared')}</p>
	<p>{$_('ai_list.limits')}</p>
	<label class="field"><span>{$_('pai.password')}</span><input class="w-field" type="password" bind:value={password} autocomplete="current-password" disabled={busy} /></label>
	{#if error}<p class="problem" role="alert">{error}</p>{/if}
	<div class="ends">
		<button type="submit" class="w-btn w-btn--primary" disabled={busy || !password || !name.trim()}>{busy ? $_('tail.connecting') : $_('pai.create')}</button>
		<button type="button" class="w-btn w-btn--quiet" disabled={busy} onclick={oncancel}>{$_('common.cancel')}</button>
	</div>
</form>

<style>
	form { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; padding: 18px 20px 20px; border-radius: var(--radius-md); background: var(--w-lift); }
	p { margin: 0; color: var(--w-mute); font: var(--w-t-small); overflow-wrap: anywhere; text-wrap: pretty; }
	.apps, .ends { display: flex; flex-wrap: wrap; gap: 8px; }
	button[aria-pressed='true'] { border-color: var(--w-sig); background: var(--w-raise); }
	.field { display: grid; gap: 6px; max-width: 22rem; font: var(--w-t-label); }
	.field + p { margin-top: -6px; }
	summary { width: fit-content; padding: 4px 0; font: var(--w-t-label); cursor: pointer; }
	summary span { color: var(--w-accent); font-weight: 400; text-decoration: underline; }
	summary:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	details[open] > summary { margin-bottom: 10px; }
	.problem { color: var(--w-danger); }
	@media (max-width: 640px) {
		form { padding: 14px 12px 16px; }
		.apps > button, .ends > button { min-height: 44px; }
		.apps > button { flex: 1 1 40%; }
		.ends > button:first-child { flex: 1; }
		summary { padding: 12px 0; }
	}
</style>
