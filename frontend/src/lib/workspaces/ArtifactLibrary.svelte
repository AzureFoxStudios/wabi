<!--
	An office tool's library (design contract §8.8): a top-aligned 880 column. Display title with
	PREVIEW, one truth line, New / Open file…, then "On this device" and "Shared with you" with mono
	counts and lift cards. Real states: skeleton while loading, an error notice in the Shared
	section when the server can't be reached (never "No shared documents"), and empty states in
	the tool's own nouns.
-->
<script lang="ts">
	import { onMount, type Snippet } from 'svelte';
	import { listLocal, onCommitted, type LocalRow } from './session';
	import { request, openWorkspace, workspaceLink, type Scope, type ArtifactKind, type Meta } from './bridge';
	import ThingDots from '$lib/context-menu/ThingDots.svelte';
	import { thing, type Thing } from '$lib/context-menu/thing';
	import { openHere, ownFileTab } from '$lib/context-menu/thingLinks';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import Skeleton from '$lib/components/ui/Skeleton.svelte';
	import Tooltip from '$lib/components/ui/Tooltip.svelte';
	import { _, dateLocale } from '$lib/i18n';

	let {
		scope,
		kind,
		label,
		onopen,
		onnew,
		onimport,
		accept,
		importOptions
	}: {
		scope: Scope;
		kind: ArtifactKind;
		label: string;
		onopen: (id: string) => void;
		onnew: () => void;
		onimport: (file: File) => void;
		accept: string;
		/** Extra import choices shown beside Open file… (Sheets: the CSV delimiter). */
		importOptions?: Snippet;
	} = $props();

	/** The names of the words for each tool. */
	const tool = $derived(kind === 'document' ? 'documents' : kind);
	const one = $derived(kind === 'document' ? 'document' : kind === 'sheets' ? 'spreadsheet' : 'presentation');
	const say = (key: string, values?: Record<string, string>) => $_(`office.library.${key}`, { values });

	let local = $state<LocalRow[]>([]);
	let shared = $state<Meta[]>([]);
	let localLoading = $state(true), sharedLoading = $state(true);
	let localError = $state(''), sharedError = $state(''), addressError = $state('');
	let address = $state('');
	let fileInput: HTMLInputElement;

	async function refreshShared() {
		sharedLoading = true;
		sharedError = '';
		try {
			const data = await request<{ artifacts: Meta[] }>(scope, '/artifacts');
			if (scope.isCurrent()) shared = data.artifacts.filter((a) => a.kind === kind);
		} catch (e) {
			if (scope.isCurrent()) sharedError = e instanceof Error ? e.message : String(e);
		} finally {
			sharedLoading = false;
		}
	}
	async function refreshLocal() {
		localError = '';
		try {
			const rows = await listLocal(scope, kind);
			if (scope.isCurrent()) local = rows;
		} catch (e) {
			localError = e instanceof Error ? e.message : String(e);
		} finally {
			localLoading = false;
		}
	}
	function openAddress() {
		addressError = '';
		try {
			let id = address.trim();
			if (id.includes('://')) {
				const url = new URL(id);
				if (new URL(scope.server).origin !== url.origin) { addressError = say('link_other_server'); return; }
				id = url.searchParams.get('workspaceArtifact') || '';
			}
			if (/^[0-9a-f-]{36}$/i.test(id)) { onopen(id); return; }
		} catch { /* Not an address. */ }
		addressError = say('link_invalid');
	}
	const edited = (at: number) => {
		const date = new Date(at);
		const today = new Date();
		const sameDay = date.toDateString() === today.toDateString();
		return say('edited_at', { time: new Intl.DateTimeFormat($dateLocale, sameDay ? { hour: '2-digit', minute: '2-digit' } : { day: 'numeric', month: 'short' }).format(date) });
	};
	/** What is only on this device has an address for a new tab and none to give away. */
	const localThing = ({ id, title }: LocalRow): Thing => ({ kind: 'office_file', title, actions: () => ({ open: () => onopen(id), newTab: ownFileTab(id, kind) }) });
	const sharedThing = ({ id, title }: Meta): Thing => ({ kind: 'office_file', title, actions: () => ({ open: () => onopen(id), href: workspaceLink(scope.server, id, kind) }) });
	const roleWord = (role: Meta['role']) => $_(role === 'owner' ? 'server_policy.role_owner' : `office.share.${role}`);
	onMount(() => {
		void refreshLocal().then(refreshShared);
		// What waited goes out by itself while somebody looks at this list. Reading it takes every file out of
		// the database, so not at each pause of somebody who types in another window, and not where nobody looks.
		let timer: ReturnType<typeof setTimeout> | undefined, stale = false;
		const look = () => { clearTimeout(timer); timer = setTimeout(() => { stale = document.hidden; if (!stale) void refreshLocal(); }, 500); };
		const seen = () => { if (stale && !document.hidden) look(); };
		const stop = onCommitted(look);
		document.addEventListener('visibilitychange', seen);
		return () => { stop(); clearTimeout(timer); document.removeEventListener('visibilitychange', seen); };
	});
</script>

<div class="workspace-library">
	<div class="workspace-library__column">
		<!-- The stage bar above shows this name and the PREVIEW tag; here it is only for screen readers. -->
		<h1 class="sr-only">{label} ({$_('maturity.preview')})</h1>
		<p class="workspace-library__truth">{say(`truth_${tool}`)}</p>
		<div class="workspace-toolbar workspace-library__actions">
			<button type="button" class="w-btn w-btn--primary" onclick={onnew}><Icon name="plus" size={16} />{say(`new_${one}`)}</button>
			<button type="button" class="w-btn" onclick={() => fileInput.click()}><Icon name="upload" size={16} />{say('open_file')}</button>
			{@render importOptions?.()}
			{#if kind === 'present'}
				<!-- Presentations shared with you open from their link; this joins one by its link. -->
				<button type="button" class="w-btn w-btn--quiet" onclick={() => openWorkspace('audience')}><Icon name="present" size={16} />{say('join_presentation')}</button>
			{/if}
		</div>
		<input class="workspace-file-input" type="file" {accept} bind:this={fileInput} onchange={(event) => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (file) onimport(file); }} />

		<section class="workspace-library__section" aria-labelledby={`lib-local-${kind}`}>
			<h2 class="workspace-library__section-title" id={`lib-local-${kind}`}>{say('on_device')} <span class="workspace-library__count">{localLoading ? '' : local.length}</span></h2>
			{#if localLoading}
				<Skeleton variant="card" rows={3} label={$_('common.loading')} class="workspace-library__skeleton" />
			{:else if localError}
				<Notice title={say('local_error_title')} text={say('local_error_body')} retryLabel={$_('common.retry')} onretry={() => void refreshLocal()} error={localError} />
			{:else if local.length}
				<div class="workspace-library__cards">
					{#each local as item (item.id)}
						{@const menu = localThing(item)}
						<div class="workspace-library__card" use:thing={menu}>
							<button type="button" class="workspace-card" data-thing-link onclick={() => onopen(item.id)}>
								<span class="workspace-card__title">{item.title}</span>
								<span class="workspace-card__meta">
									<span>{edited(item.updatedAt)}</span>
									{#if item.waiting}<span class="w-tag workspace-card__waiting">{say(item.waiting)}</span>{/if}
								</span>
							</button>
							<ThingDots thing={menu} over />
						</div>
					{/each}
				</div>
			{:else}
				<div class="workspace-library__empty">
					<p class="workspace-library__empty-title">{say(`empty_${tool}_title`)}</p>
					<p class="workspace-library__empty-text">{say(`empty_${tool}_body`)}</p>
				</div>
			{/if}
		</section>

		<section class="workspace-library__section" aria-labelledby={`lib-shared-${kind}`}>
			<div class="workspace-library__section-head">
				<h2 class="workspace-library__section-title" id={`lib-shared-${kind}`}>{say('shared_with_you')} <span class="workspace-library__count">{sharedLoading || sharedError ? '' : shared.length}</span></h2>
				<Tooltip text={say('refresh_shared')} placement="bottom">
					<button type="button" class="w-ibtn w-ibtn--sm" aria-label={say('refresh_shared')} disabled={sharedLoading} onclick={() => void refreshShared()}><Icon name="refresh" /></button>
				</Tooltip>
			</div>
			{#if sharedLoading}
				<Skeleton variant="card" rows={2} label={$_('common.loading')} class="workspace-library__skeleton" />
			{:else if sharedError}
				<Notice title={say('shared_error_title')} text={say('shared_error_body')} retryLabel={$_('common.retry')} onretry={() => void refreshShared()} error={sharedError} />
			{:else if shared.length}
				<div class="workspace-library__cards">
					{#each shared as item (item.id)}
						{@const menu = sharedThing(item)}
						<div class="workspace-library__card" use:thing={menu}>
							<a class="workspace-card" data-thing-link href={workspaceLink(scope.server, item.id, kind)} onclick={(event) => openHere(event, () => onopen(item.id))}>
								<span class="workspace-card__title">{item.title}</span>
								<span class="workspace-card__meta">
									<span class="w-seal workspace-card__seal"><Icon name="lockOpen" />{$_('privacy.state.server_readable')}</span>
									<span>{roleWord(item.role)} · {say(item.mode)}</span>
								</span>
							</a>
							<ThingDots thing={menu} over />
						</div>
					{/each}
				</div>
			{:else}
				<p class="workspace-library__empty-text">{say('shared_empty')}</p>
			{/if}
			<form class="workspace-library__open" onsubmit={(event) => { event.preventDefault(); openAddress(); }}>
				<label class="w-field workspace-library__address"><Icon name="link" /><input aria-label={say('link_label')} placeholder={say('link_hint')} bind:value={address} /></label>
				<button type="submit" class="w-btn" disabled={!address.trim()}>{say(`open_shared_${tool}`)}</button>
			</form>
			{#if addressError}<p class="workspace-library__error" role="alert"><Icon name="alert" size={16} />{addressError}</p>{/if}
		</section>
	</div>
</div>
