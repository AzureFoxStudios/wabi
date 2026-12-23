<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onMount } from 'svelte';
	import { activeServerUrl } from '$lib/serverUrl';
	import { isCurrentTailcatProxy } from '$lib/tailcatConnection';
	import { readCommunityEntryPoints, publishCommunityEntryPoints } from '$lib/api/communityEntryPoints';
	import { validCommunityEntryUrl, type CommunityEntry, type SignedCommunityRoster } from '$lib/communityRoster';

	let { owner = false }: { owner?: boolean } = $props();
	let roster: SignedCommunityRoster | null = $state(null);
	let entries: CommunityEntry[] = $state([{ nodeId: 'site_a', role: 'authority', url: '' }]);
	let password = $state('');
	let loading = $state(false);
	let saving = $state(false);
	let error = $state('');
	let notice = $state('');
	let request = 0;

	function resetDraft(next: SignedCommunityRoster | null): void {
		roster = next;
		entries = next ? next.body.entries.map((entry) => ({ ...entry })) :
			[{ nodeId: 'site_a', role: 'authority', url: '' }];
		password = '';
	}

	async function refresh(): Promise<void> {
		if (loading || saving) return;
		const server = $activeServerUrl;
		const current = ++request;
		loading = true;
		error = '';
		try {
			const next = await readCommunityEntryPoints(server);
			if (current !== request || server !== $activeServerUrl) return;
			resetDraft(next);
			notice = next ? $_('entry_points.loaded') : $_('entry_points.none_published');
		} catch (cause) {
			if (current === request) error = cause instanceof Error ? cause.message : String(cause);
		} finally {
			if (current === request) loading = false;
		}
	}

	function edit(index: number, field: keyof CommunityEntry, value: string): void {
		entries = entries.map((entry, position) => position === index ? { ...entry, [field]: value } as CommunityEntry : entry);
		notice = '';
	}

	function addAnchor(): void {
		let number = entries.length + 1;
		while (entries.some((entry) => entry.nodeId === `site_${number}`)) number++;
		entries = [...entries, { nodeId: `site_${number}`, role: 'anchor', url: '' }];
		notice = '';
	}

	function preparedEntries(): CommunityEntry[] {
		if (entries.length < 1 || entries.length > 64) throw new Error($_('entry_points.enter_range'));
		const ids = new Set<string>();
		const urls = new Set<string>();
		const prepared = entries.map((entry) => {
			const nodeId = entry.nodeId.trim();
			if (!/^[A-Za-z0-9_-]{1,64}$/.test(nodeId) || ids.has(nodeId)) {
				throw new Error($_('entry_points.unique_id'));
			}
			ids.add(nodeId);
			let parsed: URL;
			try { parsed = new URL(entry.url.trim()); }
			catch { throw new Error($_('entry_points.full_address', { values: { id: nodeId } })); }
			if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
				throw new Error($_('entry_points.no_path', { values: { id: nodeId } }));
			}
			const url = parsed.origin;
			if (!validCommunityEntryUrl(url) || urls.has(url)) {
				throw new Error($_('entry_points.unique_address', { values: { id: nodeId } }));
			}
			urls.add(url);
			return { nodeId, role: entry.role, url };
		});
		if (prepared.filter((entry) => entry.role === 'authority').length !== 1) {
			throw new Error($_('entry_points.one_authority'));
		}
		return prepared;
	}

	async function publish(): Promise<void> {
		if (!owner || loading || saving) return;
		const server = $activeServerUrl;
		const current = ++request;
		saving = true;
		error = '';
		notice = '';
		try {
			const prepared = preparedEntries();
			const next = await publishCommunityEntryPoints(server, password, roster?.body.version ?? 0, prepared);
			if (current !== request || server !== $activeServerUrl) return;
			resetDraft(next);
			notice = $_('entry_points.published', { values: { version: next.body.version } });
		} catch (cause) {
			if (current === request) error = cause instanceof Error ? cause.message : String(cause);
		} finally {
			password = '';
			if (current === request) saving = false;
		}
	}

	onMount(() => {
		void refresh();
		return () => { request++; password = ''; };
	});
</script>

<section class="entry-points" aria-label={$_('entry_points.label')}>
	<header>
		<div>
			<h3>{$_('entry_points.title')}</h3>
			<p>{$_('entry_points.desc')}</p>
		</div>
		<button type="button" class="w-btn" onclick={refresh} disabled={loading || saving}>{loading ? $_('common.loading') : $_('community_roles.reload')}</button>
	</header>
	{#if error}<p class="error" role="alert">{error}</p>{/if}
	{#if notice}<p class="notice" role="status">{notice}</p>{/if}
	{#if roster}
		<dl class="identity">
			<div><dt>{$_('entry_points.community_id')}</dt><dd><code>{roster.body.communityId}</code></dd></div>
			<div><dt>{$_('entry_points.roster_version')}</dt><dd>{roster.body.version}</dd></div>
			<div><dt>{$_('entry_points.expires')}</dt><dd>{new Date(roster.body.expiresAt * 1000).toLocaleString()}</dd></div>
		</dl>
	{:else if !loading && !error}
		<p>{$_('entry_points.no_list')}</p>
	{/if}
	{#if owner}
		{#if isCurrentTailcatProxy()}
			<p class="hint">{$_('entry_points.tailcat_temp')}</p>
		{/if}
		<div class="rows">
			{#each entries as entry, index (index)}
				<div class="entry-row">
					<label>{$_('entry_points.site_id')}<input class="w-field" value={entry.nodeId} maxlength="64" oninput={(event) => edit(index, 'nodeId', event.currentTarget.value)} /></label>
					<label>{$_('upop.role')}<select class="w-field" value={entry.role} onchange={(event) => edit(index, 'role', event.currentTarget.value)}><option value="authority">{$_('network_health.authority')}</option><option value="anchor">{$_('network_health.anchor')}</option></select></label>
					<label>{$_('entry_points.reachable')}<input class="w-field" value={entry.url} type="url" placeholder="https://site.example or https://public-ip:3001" oninput={(event) => edit(index, 'url', event.currentTarget.value)} /></label>
					<button type="button" class="w-btn" onclick={() => { entries = entries.filter((_, position) => position !== index); notice = ''; }} disabled={entries.length === 1}>{$_('profile_settings.remove')}</button>
				</div>
			{/each}
		</div>
		<div class="actions">
			<button type="button" class="w-btn" onclick={addAnchor} disabled={entries.length >= 64 || saving}>{$_('entry_points.add_site')}</button>
			<label>{$_('host_page.owner_password')}<input class="w-field" type="password" autocomplete="current-password" bind:value={password} disabled={saving} /></label>
			<button type="button" class="w-btn w-btn--primary" onclick={publish} disabled={loading || saving || !password}>{saving ? $_('crp.publishing') : $_('entry_points.publish')}</button>
		</div>
	{:else if roster}
		<ul class="read-only">
			{#each roster.body.entries as entry (entry.nodeId)}
				<li><strong>{entry.nodeId}</strong> · {entry.role} · <code>{entry.url}</code></li>
			{/each}
		</ul>
	{/if}
	<p class="hint">{$_('entry_points.footer')}</p>
</section>

<style>
	.entry-points {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 12px;
		padding: 20px 0;
		border-top: var(--w-bw) solid var(--w-line-strong);
	}
	header {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-start;
		justify-content: space-between;
		gap: 12px;
	}
	header > div {
		flex: 1 1 200px;
		min-width: 0;
	}
	h3,
	p {
		margin: 0;
	}
	h3 {
		margin-bottom: 4px;
	}
	header p,
	.hint,
	dt {
		color: var(--w-mute);
	}
	.identity {
		display: grid;
		margin: 0;
	}
	.identity div {
		display: grid;
		grid-template-columns: 144px minmax(0, 1fr);
		gap: 4px 12px;
		padding: 8px 0;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	dd {
		margin: 0;
		overflow-wrap: anywhere;
	}
	.rows {
		display: grid;
		gap: 12px;
	}
	.entry-row {
		display: grid;
		grid-template-columns: minmax(112px, 1fr) minmax(112px, 0.7fr) minmax(192px, 2fr) auto;
		align-items: end;
		gap: 8px;
	}
	label {
		display: grid;
		gap: 4px;
		min-width: 0;
		color: var(--w-mute);
		font: var(--w-t-label-sm);
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		align-items: end;
		gap: 8px;
		padding-top: 4px;
	}
	.actions label {
		flex: 0 1 240px;
	}
	.actions .w-btn--primary {
		margin-left: auto;
	}
	.error {
		color: var(--w-danger);
	}
	.notice {
		color: var(--w-text);
	}
	code {
		overflow-wrap: anywhere;
	}
	.read-only {
		margin: 0;
		padding-left: 20px;
	}
	@media (max-width: 720px) {
		.entry-row {
			grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
		}
		.entry-row label:nth-child(3) {
			grid-column: 1 / -1;
		}
		.identity div {
			grid-template-columns: minmax(0, 1fr);
		}
	}
</style>
