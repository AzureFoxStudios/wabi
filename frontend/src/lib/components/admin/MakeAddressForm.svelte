<script lang="ts">
	/** An address that posts in one channel. */
	import { _ } from '$lib/i18n';
	import type { BotRoomDeps } from '$lib/botRoomAccess';
	import { botRoomList } from '$lib/botRoomList';
	import { makeAddress, renewAddress, setBotPicture, tryAddress } from '$lib/ordinaryBots';
	import { channels } from '$lib/socket';

	let { deps, work, onmade, oncancel }: {
		deps: BotRoomDeps;
		work: () => { origin: string; isCurrent: () => boolean };
		onmade: (botUserId: number) => void;
		oncancel: () => void;
	} = $props();

	let name = $state('news');
	let picture = $state<File | null>(null);
	let room = $state('');
	let password = $state('');
	let busy = $state(false), error = $state('');
	let ready = $state.raw<{ id: number; address: string; github: string } | null>(null);
	let copied = $state('');
	let tried = $state(false);
	let renewPassword = $state('');

	const rooms = $derived(botRoomList($channels, null).filter((entry) => entry.type === 'text' || entry.type === 'announcement'));
	$effect(() => { if (!room && rooms[0]) room = rooms[0].id; });

	async function upload(file: File, origin: string, token: string): Promise<string | null> {
		const body = new FormData();
		body.append('file', file);
		const response = await fetch(`${origin}/api/upload`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body });
		const answer = await response.json().catch(() => ({}));
		return typeof answer.file_url === 'string' ? answer.file_url : typeof answer.fileUrl === 'string' ? answer.fileUrl : null;
	}

	async function create(event: SubmitEvent) {
		event.preventDefault();
		const called = name.trim().replace(/^@/, '');
		if (busy || !password || !called || !room) return;
		const spent = password, mine = work();
		password = ''; error = ''; busy = true;
		try {
			let url: string | null = null;
			if (picture) {
				await deps.refresh(mine.origin).catch(() => false);
				url = await upload(picture, mine.origin, deps.token(mine.origin) ?? '');
			}
			const made = await makeAddress(mine, called, room, url, spent, deps);
			if (!mine.isCurrent()) return;
			if (url) await setBotPicture(mine, made.botUserId, url, deps);
			ready = { id: made.botUserId, address: mine.origin + made.address, github: mine.origin + made.github };
			onmade(made.botUserId);
		} catch (cause) {
			if (mine.isCurrent()) error = cause instanceof Error ? cause.message : $_('bots.failed');
		} finally { busy = false; }
	}

	async function copy(text: string) {
		try { await navigator.clipboard.writeText(text); copied = text; }
		catch { error = $_('pai.err_copy'); }
	}

	async function tryIt() {
		if (!ready || busy) return;
		busy = true; error = '';
		try {
			await tryAddress(work(), ready.id, deps);
			tried = true;
		} catch (cause) {
			error = cause instanceof Error ? cause.message : $_('bots.failed');
		} finally { busy = false; }
	}

	async function renew(event: SubmitEvent) {
		event.preventDefault();
		if (!ready || busy || !renewPassword) return;
		const spent = renewPassword, mine = work();
		renewPassword = ''; busy = true; error = '';
		try {
			const made = await renewAddress(mine, ready.id, spent, deps);
			if (!mine.isCurrent()) return;
			ready = { id: ready.id, address: mine.origin + made.address, github: mine.origin + made.github };
			tried = false;
		} catch (cause) {
			error = cause instanceof Error ? cause.message : $_('bots.failed');
		} finally { busy = false; }
	}
</script>

{#if ready}
	<div class="ready">
		<h3>{$_('bots.address_ready')}</h3>
		<p>{$_('bots.address_hint')}</p>
		<pre>{ready.address}</pre>
		<div class="line"><button type="button" class="w-btn" onclick={() => void copy(ready!.address)}>{copied === ready.address ? $_('pai.copied') : $_('pai.copy')}</button></div>
		<p>{$_('bots.github_hint')}</p>
		<pre>{ready.github}</pre>
		<div class="line">
			<button type="button" class="w-btn" onclick={() => void copy(ready!.github)}>{copied === ready.github ? $_('pai.copied') : $_('pai.copy')}</button>
			<button type="button" class="w-btn" disabled={busy} onclick={() => void tryIt()}>{tried ? $_('bots.tried') : $_('bots.try')}</button>
		</div>
		<form class="line" onsubmit={renew}>
			<input class="w-field" type="password" bind:value={renewPassword} autocomplete="current-password" placeholder={$_('pai.password')} disabled={busy} />
			<button type="submit" class="w-btn" disabled={busy || !renewPassword}>{$_('bots.new_address')}</button>
		</form>
		{#if error}<p class="problem" role="alert">{error}</p>{/if}
		<button type="button" class="w-btn w-btn--primary" onclick={oncancel}>{$_('common.close')}</button>
	</div>
{:else}
	<form onsubmit={create} aria-label={$_('bots.address')} aria-busy={busy}>
		<label class="field"><span>{$_('ai_list.name')}</span><input class="w-field" bind:value={name} maxlength="32" autocomplete="off" disabled={busy} /></label>
		<label class="field"><span>{$_('bots.picture')}</span><input type="file" accept="image/*" disabled={busy} onchange={(event) => (picture = event.currentTarget.files?.[0] ?? null)} /></label>
		<label class="field"><span>{$_('bots.one_channel')}</span>
			<select class="w-select" bind:value={room} disabled={busy}>{#each rooms as entry (entry.id)}<option value={entry.id}>{entry.name}</option>{/each}</select>
		</label>
		<label class="field"><span>{$_('pai.password')}</span><input class="w-field" type="password" bind:value={password} autocomplete="current-password" disabled={busy} /></label>
		{#if error}<p class="problem" role="alert">{error}</p>{/if}
		<div class="ends">
			<button type="submit" class="w-btn w-btn--primary" disabled={busy || !password || !name.trim() || !room}>{busy ? $_('bots.making') : $_('bots.address')}</button>
			<button type="button" class="w-btn w-btn--quiet" disabled={busy} onclick={oncancel}>{$_('common.cancel')}</button>
		</div>
	</form>
{/if}

<style>
	form, .ready { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; padding: 18px 20px 20px; border-radius: var(--radius-md); background: var(--w-lift); }
	h3 { margin: 0; color: var(--w-text); font: var(--w-t-label); }
	p { margin: 0; color: var(--w-mute); font: var(--w-t-small); overflow-wrap: anywhere; }
	.field { display: grid; gap: 6px; max-width: 22rem; font: var(--w-t-label); }
	.ends, .line { display: flex; flex-wrap: wrap; gap: 8px; }
	pre { margin: 0; padding: 12px 14px; border: var(--w-bw) solid var(--w-line); border-radius: var(--radius-md); background: var(--w-sink); color: var(--w-text); font: var(--w-t-small); white-space: pre-wrap; overflow-wrap: anywhere; user-select: all; }
	.problem { color: var(--w-danger); }
	@media (max-width: 640px) { form, .ready { padding: 14px 12px 16px; } .ends > button { min-height: 44px; } }
</style>
