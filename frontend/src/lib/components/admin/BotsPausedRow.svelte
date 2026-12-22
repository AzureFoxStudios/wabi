<script lang="ts">
	/**
	 * Server Center › Channels: the owner's "Pause all bots" switch, above the other bot controls.
	 * Pausing asks once and needs no password; resuming says what waits and needs the password. The
	 * server decides both (`bots_paused` policy). Admins see the state and no control.
	 */
	import { onDestroy, onMount, tick, untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { requestStepupToken } from '$lib/api/stepup';
	import { getAuthToken, onAuthSessionCleared } from '$lib/authSession';
	import { loadBotsPaused, loadWaiting, needsPassword, resumeSummary, saveBotsPaused, type BotsPaused, type Waiting } from '$lib/botsPaused';
	import { activeServerUrl } from '$lib/serverUrl';
	import { currentUser, serverMembers, socket, users } from '$lib/socket';
	import Switch from '../ui/Switch.svelte';

	const uid = $props.id();
	type PolicySocket = { on: (event: string, fn: () => void) => void; off: (event: string, fn: () => void) => void };

	let view = $state<'loading' | 'ready' | 'unreadable' | 'error'>('loading');
	let current = $state.raw<BotsPaused | null>(null);
	/** Null while not counted, or when it could not be. */
	let waiting = $state.raw<Waiting | null>(null);
	let counting = $state(false);
	let asking = $state<'pause' | 'resume' | null>(null);
	/** Spent on one step-up when resuming and never kept. */
	let password = $state('');
	let saving = $state<'pause' | 'resume' | null>(null);
	let note = $state<{ key: string; error: boolean } | null>(null);
	/** Re-mounts the Switch, so that it always shows what the server says. */
	let switchKey = $state(0);
	let epoch = 0;

	let question = $state<HTMLElement | null>(null);
	let passwordField = $state<HTMLInputElement | null>(null);
	let news = $state<HTMLElement | null>(null);

	const isOwner = $derived($currentUser?.highestRole === 'owner');
	const isStaff = $derived(isOwner || $currentUser?.highestRole === 'admin');
	/** Changes only with the server, the account or its rank, not with every profile update. */
	const realm = $derived(JSON.stringify([$activeServerUrl, $currentUser?.dbUserId ?? null, $currentUser?.highestRole ?? null]));
	const paused = $derived(view === 'unreadable' || (current?.paused ?? false));
	const shownOn = $derived(asking === 'pause' ? true : asking === 'resume' ? false : paused);
	const changedBy = $derived.by(() => {
		const id = current?.changedBy;
		if (id == null) return '';
		return [$currentUser, ...$users, ...$serverMembers].find((user) => user?.dbUserId === id)?.username || String(id);
	});
	const changedAt = $derived.by(() => {
		const date = new Date(current?.changedAt ?? '');
		return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
	});

	async function refresh(): Promise<void> {
		const ticket = ++epoch, server = $activeServerUrl;
		const token = server && isStaff ? getAuthToken(server) : null;
		if (!token) { view = isStaff ? 'error' : 'loading'; return; }
		try {
			const found = await loadBotsPaused({ server, token });
			if (ticket !== epoch) return;
			current = found;
			view = found ? 'ready' : 'unreadable';
		} catch {
			if (ticket !== epoch) return;
			current = null;
			view = 'error';
		}
		switchKey += 1;
		// Someone else's change ends a question that no longer fits.
		if (view !== 'ready' || (asking === 'pause' && paused) || (asking === 'resume' && !paused)) stopAsking();
		if (paused) void count();
	}

	async function count(): Promise<void> {
		if (!isOwner) return;
		const server = $activeServerUrl, before = realm;
		const token = getAuthToken(server);
		if (!token) return;
		counting = true;
		const found = await loadWaiting({ server, token });
		if (before !== realm) return;
		counting = false;
		waiting = found;
	}

	function stopAsking(): void { asking = null; password = ''; }
	function clear(): void {
		epoch += 1;
		view = 'loading'; current = null; waiting = null; counting = false; saving = null; note = null;
		stopAsking();
	}

	$effect(() => { realm; untrack(() => { clear(); void refresh(); }); });
	onMount(() => {
		let bound: PolicySocket | null = null;
		const changed = () => { if (!saving) void refresh(); };
		const stop = socket.subscribe((next: PolicySocket | null) => {
			if (next === bound) return;
			bound?.off('bots-paused-updated', changed);
			bound = next ?? null;
			bound?.on('bots-paused-updated', changed);
		});
		const stopSession = onAuthSessionCleared(clear);
		return () => { stop(); stopSession(); bound?.off('bots-paused-updated', changed); };
	});
	onDestroy(clear);

	async function toggle(on: boolean): Promise<void> {
		if (!isOwner || view !== 'ready' || saving) return;
		note = null;
		if (asking) { cancel(); return; }
		asking = on ? 'pause' : 'resume';
		if (!on) void count();
		await tick();
		if (on) question?.focus(); else passwordField?.focus();
	}
	function cancel(): void { stopAsking(); switchKey += 1; }

	async function save(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		const wanted = asking;
		if (!wanted || !isOwner || saving) return;
		const pausing = wanted === 'pause', spent = password, server = $activeServerUrl, before = realm;
		password = '';
		if (needsPassword(paused, pausing) && !spent) return;
		saving = wanted;
		note = null;
		let sent = false;
		let result: { key: string; error: boolean };
		try {
			await ensureFreshAccessToken(server);
			const token = getAuthToken(server);
			if (!token) throw new Error('signed out');
			const proof = pausing ? undefined : await requestStepupToken(server, token, spent);
			if (before !== realm) return;
			sent = true;
			const { settled } = await saveBotsPaused({ server, token }, pausing, proof);
			result = { key: pausing ? (settled ? 'bots_paused.paused_ok' : 'bots_paused.paused_unsettled') : 'bots_paused.resumed_ok', error: false };
		} catch (error) {
			const failure = error as { status?: unknown; stage?: unknown } | null;
			const answered = typeof failure?.status === 'number';
			if (failure?.stage === 'stepup' && failure.status === 401) result = { key: 'bots_paused.wrong_password', error: true };
			else result = { key: sent && !answered ? 'bots_paused.unsure' : 'bots_paused.refused', error: true };
		}
		if (before !== realm) return;
		saving = null;
		const retry = result.key === 'bots_paused.wrong_password';
		if (!retry) {
			stopAsking();
			await refresh();
			if (before !== realm) return;
		}
		note = result;
		await tick();
		if (retry) passwordField?.focus(); else news?.focus();
	}
</script>

{#if isStaff}
	<section class="bots-paused" class:is-paused={paused} aria-labelledby="{uid}-label" aria-busy={view === 'loading' || saving !== null}>
		<div class="w-srow">
			<div class="w-srow__text">
				<h3 class="w-srow__label" id="{uid}-label">{$_('bots_paused.label')}</h3>
				<p class="w-srow__hint" id="{uid}-hint">{$_(isOwner ? 'bots_paused.hint' : 'bots_paused.hint_admin')}</p>
			</div>
			{#if isOwner && view === 'ready'}
				<div class="w-srow__control">
					{#key switchKey}
						<Switch labelledby="{uid}-label" describedby="{uid}-hint" checked={shownOn} disabled={saving !== null} onchange={(on) => void toggle(on)} />
					{/key}
				</div>
			{/if}
		</div>

		{#if view === 'loading'}
			<p role="status">{$_('bots_paused.loading')}</p>
		{:else if view === 'error'}
			<p class="is-error" role="alert">{$_('bots_paused.load_failed')} <button type="button" class="w-btn w-btn--quiet" onclick={() => void refresh()}>{$_('bots_paused.retry')}</button></p>
		{:else if view === 'unreadable'}
			<p class="state" role="alert">{$_('bots_paused.unreadable')} <button type="button" class="w-btn w-btn--quiet" onclick={() => void refresh()}>{$_('bots_paused.retry')}</button></p>
		{:else}
			<p class="state"><span class="dot" aria-hidden="true"></span><strong>{$_(paused ? 'bots_paused.state_paused' : 'bots_paused.state_running')}</strong>
				{#if changedAt}<span class="when">{$_('bots_paused.changed', { values: { name: changedBy || '?', date: changedAt } })}</span>{/if}
			</p>
		{/if}
		{#if isOwner && paused && asking !== 'resume' && view !== 'loading'}
			<p>{counting && !waiting ? $_('bots_paused.counting') : waiting ? $_('bots_paused.waiting_now', { values: waiting }) : $_('bots_paused.waiting_unknown')}</p>
		{/if}

		{#if asking && isOwner}
			<form onsubmit={save} aria-labelledby="{uid}-question">
				<p id="{uid}-question" class="question" tabindex="-1" bind:this={question}>{$_(asking === 'pause' ? 'bots_paused.pause_title' : 'bots_paused.resume_title')}</p>
				{#if asking === 'resume'}
					<div class="lines" aria-live="polite">
						{#if counting && !waiting}<p>{$_('bots_paused.counting')}</p>
						{:else}{#each resumeSummary(waiting) as line (line.key)}<p>{$_(line.key, { values: line.values ?? {} })}</p>{/each}{/if}
					</div>
					<label for="{uid}-password">{$_('bots_paused.password')}</label>
					<input id="{uid}-password" class="w-field" type="password" autocomplete="current-password" bind:this={passwordField} bind:value={password} disabled={saving !== null} aria-invalid={note?.key === 'bots_paused.wrong_password'} aria-describedby={note ? `${uid}-news` : undefined} />
				{/if}
				<div class="choices">
					<button type="submit" class={['w-btn', asking === 'pause' ? 'w-btn--danger' : 'w-btn--primary']} disabled={saving !== null || (asking === 'resume' && !password)}>{$_(asking === 'pause' ? 'bots_paused.pause' : 'bots_paused.resume')}</button>
					<button type="button" class="w-btn" onclick={cancel} disabled={saving !== null}>{$_('common.cancel')}</button>
				</div>
			</form>
		{/if}
		<div class="news" tabindex="-1" id="{uid}-news" bind:this={news}>
			{#if saving}<p role="status">{$_(saving === 'pause' ? 'bots_paused.pausing' : 'bots_paused.resuming')}</p>
			{:else if note}<p class:is-error={note.error} role={note.error ? 'alert' : 'status'}>{$_(note.key)}</p>{/if}
		</div>

		<details>
			<summary>{$_('bots_paused.more')}</summary>
			<ul>
				<li>{$_('bots_paused.more_requests')}</li>
				<li>{$_('bots_paused.more_running')}</li>
				<li>{$_('bots_paused.more_outside')}</li>
			</ul>
		</details>
	</section>
{/if}

<style>
	.bots-paused { display: grid; gap: 10px; padding: 20px; margin-bottom: 18px; border: var(--w-bw, 1px) solid var(--w-line); border-radius: calc(14px * var(--w-rs, 1)); background: var(--w-bg2); font: 400 calc(13.5px * var(--w-fs, 1))/1.5 var(--w-sans); color: var(--w-text); }
	.is-paused { border-color: color-mix(in srgb, var(--w-warn) 60%, transparent); }
	.bots-paused > .w-srow { padding-top: 0; }
	h3 { margin: 0; font: 600 calc(16px * var(--w-fs, 1))/1.4 var(--w-sans); color: var(--w-text); }
	p { margin: 0; color: var(--w-mute); overflow-wrap: anywhere; }
	.state { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; color: var(--w-text); }
	.dot { flex: none; width: 9px; height: 9px; border-radius: 50%; background: var(--w-ok); }
	.is-paused .dot { background: var(--w-warn); }
	.when { color: var(--w-mute); }
	.is-error { color: var(--w-danger); }
	form { display: grid; gap: 10px; padding: 14px; border: var(--w-bw, 1px) solid var(--w-line-strong); border-radius: calc(10px * var(--w-rs, 1)); background: var(--w-bg); }
	.question { font-weight: 600; color: var(--w-text); }
	.question, .news { outline: none; }
	.lines { display: grid; gap: 8px; }
	.lines p { color: var(--w-text); }
	label { font-weight: 600; }
	input { max-width: 24rem; }
	.choices { display: flex; flex-wrap: wrap; gap: 10px; }
	.news:not(:has(p)) { display: none; }
	summary { width: fit-content; cursor: pointer; color: var(--w-mute); border-radius: calc(6px * var(--w-rs, 1)); }
	summary:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	ul { display: grid; gap: 6px; margin: 8px 0 0; padding-inline-start: 18px; color: var(--w-mute); }
	@media (max-width: 640px) {
		.bots-paused { padding: 14px; }
		input { max-width: none; min-height: 44px; }
		.choices > button { flex: 1 1 auto; min-height: 44px; }
	}
</style>
