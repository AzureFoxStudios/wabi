<script lang="ts">
	/**
	 * Server Center › People, and the last part of the first-time set-up: the owner's recovery codes,
	 * for the day the password is lost. They are shown once, right after they are made, and leave the
	 * page when the owner says so, signs out or changes server. How it is asked is in recoveryCodes.ts.
	 */
	import { onDestroy, onMount, tick, untrack } from 'svelte';
	import { get } from 'svelte/store';
	import { _ } from '$lib/i18n';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { requestStepupToken } from '$lib/api/stepup';
	import { authSessionGeneration, getAuthToken, onAuthSessionCleared } from '$lib/authSession';
	import { promptPassword } from '$lib/confirm';
	import { codesMaybeUnseen, countRecoveryCodes, inGroups, makeRecoveryCodes, noteCodesUnseen, type CodesLeft } from '$lib/recoveryCodes';
	import { activeServerUrl } from '$lib/serverUrl';
	import { currentUser } from '$lib/socket';
	import { saveToComputer } from '$lib/workspaces/fileExport';

	let { heading = true, ondirtychange, onsaved }: {
		heading?: boolean;
		/** Codes are on the screen that nobody will see again. */
		ondirtychange?: (dirty: boolean) => void;
		onsaved?: () => void;
	} = $props();

	const uid = $props.id();
	let left = $state.raw<CodesLeft | null>(null);
	let codes = $state.raw<string[]>([]);
	/** Codes were made here and the page went away before the owner said that they have them. */
	let unseen = $state(false);
	let busy = $state(false);
	let note = $state<{ text: string; error: boolean } | null>(null);
	let news = $state<HTMLElement | null>(null);
	let sheet = $state<HTMLElement | null>(null);

	const isOwner = $derived($currentUser?.highestRole === 'owner');
	const realm = $derived(JSON.stringify([$activeServerUrl, $currentUser?.dbUserId ?? null, isOwner]));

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
		const work = scope(), found = await countRecoveryCodes(await place(work.server));
		if (work.here()) left = found;
	}
	function show(next: string[]): void { codes = next; ondirtychange?.(next.length > 0); }
	function clear(): void { left = null; unseen = false; show([]); busy = false; note = null; }
	$effect(() => { realm; untrack(() => { clear(); unseen = codesMaybeUnseen(realm); void load(); }); });
	onMount(() => onAuthSessionCleared(clear));
	onDestroy(clear);

	async function make(): Promise<void> {
		if (busy) return;
		const work = scope(), account = realm;
		note = null;
		for (let problem = ''; ;) {
			const password = await promptPassword({
				title: $_('recovery_codes.make_title'), body: [problem, $_('recovery_codes.make_body')].filter(Boolean).join(' '),
				label: $_('recovery_codes.password'), confirm: $_('recovery_codes.make'), cancel: $_('common.cancel')
			});
			if (!password || !work.here()) return;
			busy = true;
			const at = await place(work.server);
			if (!work.here()) return;
			noteCodesUnseen(account, true);
			const answer = await makeRecoveryCodes(at, password, requestStepupToken);
			if (answer.outcome !== 'done' && answer.text !== 'recovery_codes.unsure') noteCodesUnseen(account, unseen);
			if (!work.here()) return;
			busy = false;
			if (answer.outcome === 'password') { problem = $_(answer.text, { values: { reason: answer.reason ?? '' } }); continue; }
			if (answer.outcome === 'done') {
				show(answer.codes.map(inGroups));
				unseen = false;
				left = { view: 'ready', unused: answer.codes.length, former: 0 };
				onsaved?.();
				await tick();
				sheet?.focus();
				return;
			}
			note = { text: $_(answer.text, { values: { reason: answer.reason ?? '' } }), error: true };
			break;
		}
		await load();
		await tick();
		news?.focus();
	}

	async function copy(): Promise<void> {
		try {
			await navigator.clipboard.writeText(codes.join('\n'));
			note = { text: $_('recovery_codes.copied'), error: false };
		} catch { note = { text: $_('recovery_codes.copy_failed'), error: true }; }
	}
	async function save(): Promise<void> {
		const text = [
			$_('recovery_codes.file_title', { values: { server: get(activeServerUrl) } }), '', ...codes, '', $_('recovery_codes.file_how'), $_('recovery_codes.once'), $_('recovery_codes.keep')
		].join('\r\n');
		const phase = await saveToComputer('wabi-recovery-codes.txt', new Blob([`${text}\r\n`], { type: 'text/plain;charset=utf-8' })).catch(() => 'error' as const);
		if (phase === 'saved' || phase === 'download-requested') note = { text: $_('recovery_codes.file_saved'), error: false };
		else if (phase !== 'cancelled') note = { text: $_('recovery_codes.save_failed'), error: true };
	}
	async function done(): Promise<void> {
		noteCodesUnseen(realm, false);
		show([]);
		note = { text: $_('recovery_codes.put_away'), error: false };
		await tick();
		news?.focus();
	}
</script>

{#if isOwner}
	<section class="recovery-codes" aria-label={heading ? undefined : $_('recovery_codes.title')} aria-labelledby={heading ? `${uid}-title` : undefined} aria-busy={busy}>
		{#if heading}<h3 id="{uid}-title">{$_('recovery_codes.title')}</h3>{/if}
		<p>{$_('recovery_codes.hint')}</p>
		{#if codes.length}
			<div class="sheet" tabindex="-1" bind:this={sheet} role="group" aria-label={$_('recovery_codes.new_label')}>
				<p class="strong">{$_('recovery_codes.shown_once')}</p>
				<ol>{#each codes as code (code)}<li><code translate="no">{code}</code></li>{/each}</ol>
				<p>{$_('recovery_codes.once')}</p>
				<p>{$_('recovery_codes.keep')}</p>
				<div class="buttons">
					<button type="button" class="w-btn w-btn--primary" onclick={() => void save()}>{$_('recovery_codes.save')}</button>
					<button type="button" class="w-btn" onclick={() => void copy()}>{$_('recovery_codes.copy')}</button>
					<button type="button" class="w-btn w-btn--quiet" onclick={() => void done()}>{$_('recovery_codes.done')}</button>
				</div>
			</div>
		{:else}
			{#if left?.view === 'ready'}<p class="strong">{$_('recovery_codes.left', { values: { count: left.unused } })}</p>
			{:else if left?.view === 'error'}<p class="is-error">{$_('recovery_codes.unknown')}</p>{/if}
			{#if left?.view === 'ready' && left.former > 0}<p class="is-error">{$_('recovery_codes.former')}</p>{/if}
			{#if unseen}<p class="is-error">{$_('recovery_codes.unseen')}</p>{/if}
			{#if left?.view === 'old'}<p>{$_('recovery_codes.old_server')}</p>
			{:else}
				<p>{$_('recovery_codes.rules')}</p>
				<button type="button" class="w-btn" disabled={busy || left === null} onclick={() => void make()}>{$_(left?.view === 'ready' && left.unused > 0 ? 'recovery_codes.make_new' : 'recovery_codes.make')}</button>
			{/if}
		{/if}
		<div class="news" tabindex="-1" bind:this={news}>{#if note}<p class:is-error={note.error} role={note.error ? 'alert' : 'status'}>{note.text}</p>{/if}</div>
	</section>
{/if}

<style>
	.recovery-codes { display: grid; justify-items: start; gap: 12px; padding: 0 0 24px; font: 400 calc(13.5px * var(--w-fs, 1))/1.5 var(--w-sans); color: var(--w-text); }
	h3 { margin: 0; font: 600 calc(16px * var(--w-fs, 1))/1.4 var(--w-sans); }
	p { max-width: 68ch; margin: 0; color: var(--w-mute); overflow-wrap: anywhere; }
	.strong { color: var(--w-text); font-weight: 500; }
	.sheet { display: grid; gap: 12px; box-sizing: border-box; width: 100%; padding: 16px; border: var(--w-bw, 1px) solid var(--w-line-strong); border-radius: var(--radius-md); }
	.sheet:focus { outline: none; }
	.sheet:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	ol { display: grid; gap: 8px; margin: 0; padding: 0 0 0 1.8em; color: var(--w-mute); }
	code { display: block; text-wrap: balance; color: var(--w-text); font: 400 calc(14px * var(--w-fs, 1))/1.5 var(--w-mono); overflow-wrap: anywhere; user-select: all; }
	.buttons { display: flex; flex-wrap: wrap; gap: 8px; }
	.news { outline: none; }
	.news:not(:has(p)) { display: none; }
	.is-error { color: var(--w-danger); }
</style>
