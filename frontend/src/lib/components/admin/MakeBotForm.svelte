<script lang="ts">
	/** Make an ordinary bot: name, picture, channels and rights, then the key and a ready program. */
	import { _ } from '$lib/i18n';
	import { saveBotRooms, type BotRoomDeps } from '$lib/botRoomAccess';
	import { botRoomList, chooseAll, plannedChanges, type BotRoomChoices } from '$lib/botRoomList';
	import { botHere, makeBot, setBotPicture } from '$lib/ordinaryBots';
	import { exampleFile, exampleRun, filledExample, type BotLanguage } from '$lib/botExamples';
	import { channels } from '$lib/socket';
	import { activeServerUrl } from '$lib/serverUrl';
	import BotRoomList from '../BotRoomList.svelte';

	let { deps, work, onmade, oncancel }: {
		deps: BotRoomDeps;
		work: () => { origin: string; isCurrent: () => boolean };
		onmade: (botUserId: number) => void;
		oncancel: () => void;
	} = $props();

	const uid = $props.id();
	let name = $state('dice');
	let picture = $state<File | null>(null);
	let picked = $state.raw<BotRoomChoices | null>(null);
	let password = $state('');
	let busy = $state(false), error = $state('');
	let ready = $state.raw<{ id: number; key: string; name: string } | null>(null);
	let language = $state<BotLanguage>('js');
	let here = $state(false);
	let copied = $state('');

	const offered = $derived(botRoomList($channels, null));
	const choices = $derived(picked ?? chooseAll(offered, 'answer'));
	const program = $derived(ready ? filledExample(language, $activeServerUrl, ready.key) : '');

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
		if (busy || !password || !called) return;
		const spent = password, mine = work();
		password = ''; error = ''; busy = true;
		try {
			const made = await makeBot(mine, called, spent, deps);
			if (!mine.isCurrent()) return;
			if (picture) {
				await deps.refresh(mine.origin).catch(() => false);
				const url = await upload(picture, mine.origin, deps.token(mine.origin) ?? '');
				if (url) await setBotPicture(mine, made.botUserId, url, deps);
			}
			const rooms = plannedChanges(offered, choices);
			if (rooms.length) await saveBotRooms({ ...mine, botUserId: made.botUserId, changes: rooms, password: spent }, deps);
			ready = { id: made.botUserId, key: made.botToken, name: made.username };
			onmade(made.botUserId);
			void watch(made.botUserId, mine);
		} catch (cause) {
			if (mine.isCurrent()) error = cause instanceof Error ? cause.message : $_('bots.failed');
		} finally { busy = false; }
	}

	async function watch(id: number, mine: { origin: string; isCurrent: () => boolean }) {
		for (let n = 0; n < 60 && mine.isCurrent() && !here; n++) {
			here = await botHere(mine, id, deps);
			if (!here) await deps.wait(2000);
		}
	}

	async function copy(text: string) {
		try { await navigator.clipboard.writeText(text); copied = text; }
		catch { error = $_('pai.err_copy'); }
	}

	function saveProgram() {
		if (!ready) return;
		const blob = new Blob([program], { type: 'text/plain' });
		const link = document.createElement('a');
		link.href = URL.createObjectURL(blob);
		link.download = exampleFile(language);
		link.click();
		URL.revokeObjectURL(link.href);
	}
</script>

{#if ready}
	<div class="ready" aria-labelledby="{uid}-ready">
		<h3 id="{uid}-ready">{$_('bots.ready', { values: { name: ready.name } })}</h3>
		<p>{$_('bots.hears')}</p>
		<label class="field"><span>{$_('bots.key')}</span><input class="w-field" readonly value={ready.key} /></label>
		<div class="line">
			<button type="button" class="w-btn" onclick={() => void copy(ready!.key)}>{copied === ready.key ? $_('pai.copied') : $_('pai.copy')}</button>
		</div>
		<div class="apps" role="group" aria-label={$_('bots.language')}>
			<button type="button" class="w-btn" aria-pressed={language === 'js'} onclick={() => (language = 'js')}>JavaScript</button>
			<button type="button" class="w-btn" aria-pressed={language === 'py'} onclick={() => (language = 'py')}>Python</button>
		</div>
		<p>{$_('bots.run', { values: { file: exampleFile(language), run: exampleRun(language), name: ready.name } })}</p>
		<pre>{program}</pre>
		<div class="line">
			<button type="button" class="w-btn" onclick={() => void copy(program)}>{copied === program ? $_('pai.copied') : $_('pai.copy')}</button>
			<button type="button" class="w-btn" onclick={saveProgram}>{$_('bots.save')}</button>
		</div>
		<p role="status">{here ? $_('bots.here') : $_('bots.waiting')}</p>
		<button type="button" class="w-btn w-btn--primary" onclick={oncancel}>{$_('common.close')}</button>
	</div>
{:else}
	<form onsubmit={create} aria-label={$_('bots.make')} aria-busy={busy}>
		<label class="field"><span>{$_('ai_list.name')}</span><input class="w-field" bind:value={name} maxlength="32" autocomplete="off" autocapitalize="none" spellcheck="false" disabled={busy} /></label>
		<label class="field"><span>{$_('bots.picture')}</span><input type="file" accept="image/*" disabled={busy} onchange={(event) => (picture = event.currentTarget.files?.[0] ?? null)} /></label>
		<details>
			<summary>{picked === null ? $_('ai_list.all_rooms', { values: { count: offered.length } }) : $_('ai_list.some_rooms', { values: { count: plannedChanges(offered, choices).length, all: offered.length } })} <span>{$_('ai_list.change')}</span></summary>
			<BotRoomList rooms={offered} {choices} onchoose={(next) => (picked = next)} label={$_('ai_list.rooms')} isNew disabled={busy} />
		</details>
		<label class="field"><span>{$_('pai.password')}</span><input class="w-field" type="password" bind:value={password} autocomplete="current-password" disabled={busy} /></label>
		{#if error}<p class="problem" role="alert">{error}</p>{/if}
		<div class="ends">
			<button type="submit" class="w-btn w-btn--primary" disabled={busy || !password || !name.trim()}>{busy ? $_('bots.making') : $_('bots.make')}</button>
			<button type="button" class="w-btn w-btn--quiet" disabled={busy} onclick={oncancel}>{$_('common.cancel')}</button>
		</div>
	</form>
{/if}

<style>
	form, .ready { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; padding: 18px 20px 20px; border-radius: var(--radius-md); background: var(--w-lift); }
	h3 { margin: 0; color: var(--w-text); font: var(--w-t-label); }
	p { margin: 0; color: var(--w-mute); font: var(--w-t-small); overflow-wrap: anywhere; }
	.field { display: grid; gap: 6px; max-width: 22rem; font: var(--w-t-label); }
	.apps, .ends, .line { display: flex; flex-wrap: wrap; gap: 8px; }
	button[aria-pressed='true'] { border-color: var(--w-sig); background: var(--w-raise); }
	summary { width: fit-content; padding: 4px 0; font: var(--w-t-label); cursor: pointer; }
	summary span { color: var(--w-accent); font-weight: 400; text-decoration: underline; }
	pre { margin: 0; padding: 12px 14px; border: var(--w-bw) solid var(--w-line); border-radius: var(--radius-md); background: var(--w-sink); color: var(--w-text); font: var(--w-t-small); white-space: pre-wrap; overflow-wrap: anywhere; user-select: all; }
	.problem { color: var(--w-danger); }
	@media (max-width: 640px) {
		form, .ready { padding: 14px 12px 16px; }
		.ends > button, .apps > button { min-height: 44px; }
	}
</style>
