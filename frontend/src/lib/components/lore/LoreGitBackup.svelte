<script lang="ts">
	/** Git backup of a project (Settings › Git backup), for the owner of the server only. */
	import { onDestroy, onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { confirmAction } from '$lib/confirm';
	import { getLoreGitBackup, getLoreGitBackupVersions, removeLoreGitBackup, restoreLoreGitBackup, runLoreGitBackup, setLoreGitBackup, type LoreGitBackup, type LoreGitBackupVersion } from '$lib/api/lore';
	import Notice from '$lib/components/ui/Notice.svelte';

	let { channelId, getToken, onrestored }: { channelId: number; getToken: () => string | null; onrestored?: () => void } = $props();

	const PROBLEMS = ['address', 'sign_in', 'not_found', 'moved', 'unreachable', 'refused', 'read_only_copy', 'no_repo', 'not_empty', 'no_version'];
	let backup = $state<LoreGitBackup | null>(null);
	let loaded = $state(false);
	let failed = $state<unknown>(null);
	let wrong = $state('');
	let busy = $state(false);
	let editing = $state(false);
	let address = $state('');
	let secret = $state('');
	let automatic = $state(true);
	let versions = $state<LoreGitBackupVersion[]>([]);
	let chosen = $state('');
	/** Files are on their way back; what `restoredAt` was before. */
	let bringing = $state<{ before: number | null } | null>(null);
	let gone = false;
	let later: ReturnType<typeof setTimeout> | undefined;

	const sameAddress = $derived(!!backup && address.trim() === backup.address);
	const when = (seconds: number) => new Date(seconds * 1000).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
	const problem = $derived(backup?.problem ? $_(`lore_backup.problem_${PROBLEMS.includes(backup.problem) ? backup.problem : 'here'}`) : '');

	function take(next: LoreGitBackup | null) {
		if (gone) return;
		backup = next;
		loaded = true;
		clearTimeout(later);
		if (next?.running) { later = setTimeout(() => void load(), 2000); return; }
		if (bringing && (next?.restoredAt ?? null) !== bringing.before) onrestored?.();
		bringing = null;
		if (next?.problem === 'empty') void loadVersions();
	}

	async function loadVersions() {
		const token = getToken();
		if (!token) return;
		try {
			const found = await getLoreGitBackupVersions(token, channelId);
			if (gone) return;
			versions = found;
			if (!found.some((version) => version.commit === chosen)) chosen = found[0]?.commit ?? '';
		} catch (error) { if (!gone) failed = error; }
	}

	async function restore() {
		bringing = { before: backup?.restoredAt ?? null };
		if (!(await act((token) => restoreLoreGitBackup(token, channelId, chosen)))) bringing = null;
	}

	async function load() {
		const token = getToken();
		if (!token || gone) return;
		try { take(await getLoreGitBackup(token, channelId)); failed = null; }
		catch (error) { if (!gone) failed = error; }
	}

	async function act(work: (token: string) => Promise<LoreGitBackup | null>): Promise<boolean> {
		const token = getToken();
		if (!token || busy) return false;
		busy = true;
		wrong = '';
		try { take(await work(token)); return true; }
		catch (error) {
			if (!gone) wrong = $_(`lore_backup.${{ 400: 'check_input', 409: 'taken' }[(error as { status?: number })?.status ?? 0] ?? 'not_saved'}`);
			return false;
		} finally { busy = false; }
	}

	function edit() {
		address = backup?.address ?? '';
		automatic = backup?.automatic ?? true;
		secret = '';
		wrong = '';
		editing = true;
	}

	async function save() {
		const wanted = { address: address.trim(), automatic, ...(secret.trim() ? { token: secret.trim() } : {}) };
		if (!(await act((token) => setLoreGitBackup(token, channelId, wanted)))) return;
		secret = '';
		editing = false;
		await act((token) => runLoreGitBackup(token, channelId));
	}

	async function remove() {
		const sure = await confirmAction({ title: $_('lore_backup.remove_title'), body: $_('lore_backup.remove_body'), confirm: $_('lore_backup.remove'), danger: true });
		if (sure && (await act((token) => removeLoreGitBackup(token, channelId)))) editing = false;
	}

	onMount(() => void load());
	onDestroy(() => { gone = true; clearTimeout(later); });
</script>

<section class="lw-set" data-testid="lore-git-backup"><h3>{$_('lore_backup.title')}</h3><div>
	<p>{$_('lore_backup.what')}</p>
	{#if failed && !loaded}
		<Notice title={$_('lore_backup.load_failed')} error={failed} onretry={() => void load()} />
	{:else if loaded && (editing || !backup)}
		{#if editing}
			<form class="lw-backup" onsubmit={(event) => { event.preventDefault(); void save(); }}>
				<label><span class="w-label">{$_('lore_backup.address')}</span><input class="w-field" type="url" bind:value={address} required disabled={busy} placeholder="https://github.com/you/backup.git" autocomplete="off" /></label>
				<label><span class="w-label">{$_('lore_backup.token')}</span><input class="w-field" type="password" bind:value={secret} required={!sameAddress} disabled={busy} autocomplete="off" placeholder={sameAddress ? $_('lore_backup.token_kept') : ''} /></label>
				<p>{$_('lore_backup.token_help')}</p>
				<label class="w-choice"><input class="w-check" type="checkbox" bind:checked={automatic} disabled={busy} /><span>{$_('lore_backup.automatic')}</span></label>
				{#if wrong}<Notice title={wrong} />{/if}
				<div class="lw-acts"><button type="submit" class="w-btn w-btn--sm w-btn--primary" disabled={busy}>{$_('lore_backup.save')}</button><button type="button" class="w-btn w-btn--sm w-btn--quiet" disabled={busy} onclick={() => editing = false}>{$_('common.cancel')}</button></div>
			</form>
		{:else}
			<div class="lw-acts"><button type="button" class="w-btn w-btn--sm" onclick={edit}>{$_('lore_backup.set_up')}</button></div>
		{/if}
	{:else if backup}
		<dl>
			<dt>{$_('lore_backup.address')}</dt><dd>{backup.address}</dd>
			<dt>{$_('lore_backup.last')}</dt><dd role="status">{backup.running ? $_(bringing ? 'lore_backup.restoring' : 'lore_backup.running') : backup.madeAt ? $_('lore_backup.made', { values: { when: when(backup.madeAt), count: backup.files } }) : $_('lore_backup.never')}</dd>
			<dt>{$_('lore_backup.next')}</dt><dd>{backup.automatic ? $_('lore_backup.after_changes') : $_('lore_backup.by_hand')}</dd>
		</dl>
		{#if backup.restoredAt && !backup.running && backup.problem !== 'empty'}<p>{$_('lore_backup.restored', { values: { when: when(backup.restoredAt) } })}</p>{/if}
		{#if backup.problem === 'empty' && !backup.running}
			<Notice tone="info" title={$_('lore_backup.empty_title')} text={$_('lore_backup.empty_text')} />
			{#if versions.length}
				<form class="lw-backup" onsubmit={(event) => { event.preventDefault(); void restore(); }}>
					<label><span class="w-label">{$_('lore_backup.version')}</span><select class="w-field" bind:value={chosen} disabled={busy}>{#each versions as version (version.commit)}<option value={version.commit}>{when(version.at)}</option>{/each}</select></label>
					<div class="lw-acts"><button type="submit" class="w-btn w-btn--sm w-btn--primary" disabled={busy || !chosen}>{$_('lore_backup.restore')}</button></div>
				</form>
			{/if}
		{:else if problem && !backup.running}<Notice title={$_('lore_backup.failed', { values: { when: when(backup.problemAt ?? 0) } })} text={problem} />{/if}
		{#if backup.leftOut}<Notice tone="warn" title={$_('lore_backup.left_out', { values: { count: backup.leftOut } })} text={backup.leftOutNames.join(', ')} />{/if}
		{#if wrong}<Notice title={wrong} />{/if}
		<div class="lw-acts">
			<button type="button" class="w-btn w-btn--sm" class:w-btn--primary={backup.problem !== 'empty'} disabled={busy || backup.running} onclick={() => void act((token) => runLoreGitBackup(token, channelId))}>{$_('lore_backup.now')}</button>
			<button type="button" class="w-btn w-btn--sm" disabled={busy} onclick={edit}>{$_('lore_backup.change')}</button>
			<button type="button" class="w-btn w-btn--sm w-btn--quiet" disabled={busy} onclick={() => void remove()}>{$_('lore_backup.remove')}</button>
		</div>
	{/if}
</div></section>

<style>
	.lw-backup { display: grid; gap: 12px; width: 100%; max-width: 480px; }
	.lw-backup > label:not(.w-choice) { display: grid; gap: 4px; }
	dd { overflow-wrap: anywhere; }
</style>
