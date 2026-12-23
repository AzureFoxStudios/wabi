<script lang="ts">
	/**
	 * Server Center › AI: after the server changed hands, the bots whose key the former owner may
	 * still have, each with a button for a new key. Gone when all are renewed or the owner says
	 * "I know". The server works the list out; what an answer means is in botKeysAfterHandover.ts.
	 */
	import { onDestroy, onMount, tick, untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { requestStepupToken } from '$lib/api/stepup';
	import { askText } from '$lib/ask';
	import { authSessionGeneration, getAuthToken, onAuthSessionCleared } from '$lib/authSession';
	import { knowOldBotKeys, loadOldBotKeys, renewBotKey, type OldBotKey, type OldBotKeys } from '$lib/botKeysAfterHandover';
	import { promptPassword } from '$lib/confirm';
	import { activeServerUrl } from '$lib/serverUrl';
	import { currentUser } from '$lib/socket';

	const uid = $props.id();
	let list = $state.raw<OldBotKeys | null>(null);
	let busy = $state(false);
	let note = $state<{ text: string; error: boolean } | null>(null);
	let news = $state<HTMLElement | null>(null);

	const isOwner = $derived($currentUser?.highestRole === 'owner');
	const realm = $derived(JSON.stringify([$activeServerUrl, $currentUser?.dbUserId ?? null, isOwner]));
	const bots = $derived(list?.view === 'ready' ? list.bots : []);
	const shown = $derived(isOwner && (bots.length > 0 || list?.view === 'unreadable' || note !== null));

	/** The server, account and visit this work belongs to, taken before anything is awaited. */
	function scope() {
		const server = $activeServerUrl, before = realm, generation = authSessionGeneration(server);
		return { server, here: () => before === realm && generation === authSessionGeneration(server) };
	}
	async function place(server: string) {
		await ensureFreshAccessToken(server).catch(() => undefined);
		return { server, token: getAuthToken(server) ?? '' };
	}
	async function load(): Promise<void> {
		if (!isOwner) return;
		const work = scope(), found = await loadOldBotKeys(await place(work.server));
		if (work.here()) list = found;
	}
	function clear(): void { list = null; busy = false; note = null; }
	$effect(() => { realm; untrack(() => { clear(); void load(); }); });
	onMount(() => onAuthSessionCleared(clear));
	onDestroy(clear);

	async function renew(bot: OldBotKey): Promise<void> {
		if (busy) return;
		const work = scope(), values = { bot: bot.name };
		note = null;
		for (let problem = ''; ;) {
			const password = await promptPassword({
				title: $_('bot_keys.renew_title', { values }), body: [problem, $_('bot_keys.renew_body')].filter(Boolean).join(' '),
				label: $_('bot_keys.password'), confirm: $_('bot_keys.renew'), cancel: $_('common.cancel')
			});
			if (!password || !work.here()) return;
			busy = true;
			const answer = await renewBotKey(await place(work.server), bot.id, password, requestStepupToken);
			if (!work.here()) return;
			busy = false;
			if (answer.outcome === 'password') { problem = $_(answer.text, { values: { reason: answer.reason ?? '' } }); continue; }
			if (answer.outcome === 'done') {
				await askText({ title: $_('bot_keys.new_title', { values }), body: $_('bot_keys.new_body'), label: $_('bot_keys.new_label'), value: answer.key, readonly: true, confirm: $_('bot_keys.new_done'), cancel: $_('common.close') });
				if (!work.here()) return;
				note = { text: $_('bot_keys.renewed', { values }), error: false };
			} else note = { text: $_(answer.text, { values: { reason: answer.reason ?? '' } }), error: true };
			break;
		}
		await load();
		await tick();
		news?.focus();
	}

	async function know(): Promise<void> {
		if (busy) return;
		const work = scope();
		busy = true; note = null;
		const noted = await knowOldBotKeys(await place(work.server));
		if (!work.here()) return;
		busy = false;
		note = noted ? { text: $_('bot_keys.known'), error: false } : { text: $_('bot_keys.unsure'), error: true };
		await load();
		await tick();
		news?.focus();
	}
</script>

{#if shown}
	<section class="old-keys" aria-labelledby="{uid}-title" aria-busy={busy}>
		<h3 id="{uid}-title">{$_('bot_keys.title')}</h3>
		<div class="news" tabindex="-1" bind:this={news}>{#if note}<p class:is-error={note.error} role={note.error ? 'alert' : 'status'}>{note.text}</p>{/if}</div>
		{#if list?.view === 'unreadable'}
			<p class="is-error" role="alert">{$_('bot_keys.unreadable')}</p>
		{:else if bots.length}
			<p>{$_('bot_keys.hint')}</p>
			<ul aria-labelledby="{uid}-title">
				{#each bots as bot (bot.id)}
					<li><strong><bdi>{bot.name}</bdi></strong><button type="button" class="w-btn" aria-label={$_('bot_keys.renew_name', { values: { bot: bot.name } })} disabled={busy} onclick={() => void renew(bot)}>{$_('bot_keys.renew')}</button></li>
				{/each}
			</ul>
			<button type="button" class="w-btn w-btn--quiet" disabled={busy} onclick={() => void know()}>{$_('bot_keys.know')}</button>
		{/if}
	</section>
{/if}

<style>
	.old-keys { display: grid; justify-items: start; gap: 12px; padding: 0 0 24px; font: 400 calc(13.5px * var(--w-fs, 1))/1.5 var(--w-sans); color: var(--w-text); }
	h3 { margin: 0; font: 600 calc(16px * var(--w-fs, 1))/1.4 var(--w-sans); }
	p { margin: 0; color: var(--w-mute); overflow-wrap: anywhere; }
	ul { display: grid; width: 100%; margin: 0; padding: 0; list-style: none; }
	li { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 0; border-top: var(--w-bw, 1px) solid var(--w-line); }
	strong { min-width: 0; overflow-wrap: anywhere; }
	.news { outline: none; }
	.news:not(:has(p)) { display: none; }
	.is-error { color: var(--w-danger); }
</style>
