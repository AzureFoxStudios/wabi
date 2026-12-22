<script lang="ts">
	import { _ } from '$lib/i18n';
	import { getAuthToken } from '$lib/authSession';
	import { parseLoreChannelId } from '$lib/api/lore';
	import {
		createLoreRepo,
		checkLoreHealth,
		linkLoreExternalRepo,
		linkLoreRepo,
		importLoreRepo
	} from '$lib/api/lore';
	import { loadLoreRepo, loadLoreHealth, loreHealth } from '$lib/loreStore';

	import Notice from '../ui/Notice.svelte';
	import Segmented from '../ui/Segmented.svelte';
	import LoreDialog from './LoreDialog.svelte';

	interface Props {
		channelId: string;
		onConnected: () => void;
		onClose: () => void;
	}

	let { channelId, onConnected, onClose }: Props = $props();

	type Mode = 'create' | 'link' | 'external';
	type ExternalTarget = 'track' | 'import';

	let mode = $state<Mode>('create');
	let externalTarget = $state<ExternalTarget>('track');
	let repoName = $state('');
	let upstreamUrl = $state('');
	let autoBranchOnUpload = $state(false);
	let creating = $state(false);
	let error = $state<string | null>(null);
	let health = $state<string | null>(null);

	async function checkHealth() {
		try {
			const token = getAuthToken();
			if (!token) return;
			const result = await checkLoreHealth(token);
			health = result.status;
			loreHealth.set(result.status);
		} catch {
			health = 'error';
			loreHealth.set('error');
		}
	}

	function describeError(status: number | undefined, fallback: string): string {
		if (status === 409) return $_('lconn.err_name_taken');
		if (status === 502) return $_('lconn.err_source_unreachable');
		return fallback;
	}

	function defaultNameFromUrl(url: string): string {
		try {
			const parsed = new URL(url.trim());
			const last = parsed.pathname.split('/').filter(Boolean).pop();
			return last || parsed.hostname.replace(/^www\./, '');
		} catch {
			return '';
		}
	}

	function submitLabel(): string {
		if (creating) {
			if (mode === 'create') return $_('lconn.creating');
			if (mode === 'link') return $_('lconn.linking');
			return externalTarget === 'track' ? $_('lconn.tracking') : $_('lconn.importing');
		}
		if (mode === 'create') return $_('lconn.submit_create');
		if (mode === 'link') return $_('lconn.submit_link');
		return externalTarget === 'track' ? $_('lconn.submit_track') : $_('lconn.submit_import');
	}

	async function handleConnect() {
		const token = getAuthToken();
		const numericChannelId = parseLoreChannelId(channelId);
		if (!token || !numericChannelId) {
			error = $_('lconn.err_no_channel');
			return;
		}

		error = null;

		if (mode === 'create') {
			if (!repoName.trim()) {
				error = $_('lconn.err_name_required');
				return;
			}
			creating = true;
			try {
				await createLoreRepo(token, numericChannelId, repoName.trim(), {
					auto_branch_on_upload: autoBranchOnUpload
				});
			} catch (e: any) {
				error = e?.message || $_('lconn.err_create_failed');
				creating = false;
				return;
			}
		} else if (mode === 'link') {
			if (!repoName.trim()) {
				error = $_('lconn.err_link_name_required');
				return;
			}
			creating = true;
			try {
				// Through the shared client, so it reaches the right server from the desktop app too.
				await linkLoreRepo(token, numericChannelId, repoName.trim());
			} catch (e: any) {
				error = e?.message || $_('lconn.err_link_failed');
				creating = false;
				return;
			}
		} else {
			if (!upstreamUrl.trim()) {
				error = $_('lconn.err_url_required');
				return;
			}
			const name = repoName.trim() || defaultNameFromUrl(upstreamUrl);
			if (!name) {
				error = $_('lconn.err_name_for_space');
				return;
			}
			creating = true;
			try {
				if (externalTarget === 'track') {
					await linkLoreExternalRepo(token, numericChannelId, upstreamUrl.trim(), name);
				} else {
					await importLoreRepo(token, numericChannelId, upstreamUrl.trim(), name);
				}
			} catch (e: any) {
				error = describeError(e?.status, e?.message || $_('lconn.err_connect_failed'));
				creating = false;
				return;
			}
		}

		await loadLoreRepo();
		await loadLoreHealth();
		onConnected();
	}

	$effect(() => {
		checkHealth();
	});
</script>

<LoreDialog title={$_('lconn.title')} busy={creating} {onClose}>
	{#if health === 'error' || health === 'disabled'}<Notice tone="warn" title={$_(health === 'error' ? 'lconn.warn_unreachable' : 'lconn.warn_disabled')} />{/if}
	<Segmented mode="pressed" label={$_('lconn.mode_group')} options={[{ value: 'create', label: $_('lconn.mode_new') }, { value: 'link', label: $_('lconn.mode_link') }, { value: 'external', label: 'GitHub / GitLab' }]} value={mode} onchange={(next) => { mode = next as Mode; error = null; }} />
	<form id="lore-connect-form" onsubmit={(event) => { event.preventDefault(); void handleConnect(); }}>
		{#if mode === 'external'}
			<label>{$_('lconn.source_url_label')}<input class="w-field" type="text" inputmode="url" bind:value={upstreamUrl} disabled={creating} placeholder="https://github.com/org/project" /></label>
			<fieldset>
				<legend class="sr-only">{$_('lconn.mode_group')}</legend>
				<label class="w-choice"><input class="w-radio" type="radio" name="lore-external" value="track" bind:group={externalTarget} disabled={creating} /><span>{$_('lconn.track_btn')}</span></label>
				<label class="w-choice"><input class="w-radio" type="radio" name="lore-external" value="import" bind:group={externalTarget} disabled={creating} /><span>{$_('lconn.import_btn')}</span></label>
			</fieldset>
		{/if}
		<label>{$_('lconn.space_name')}<input class="w-field" type="text" bind:value={repoName} disabled={creating} placeholder={$_(mode === 'link' ? 'lconn.placeholder_existing' : 'lconn.placeholder_project')} />
			<small>{$_(mode === 'create' ? 'lconn.hint_create' : mode === 'link' ? 'lconn.hint_link' : 'lconn.hint_external_name')}</small></label>
		{#if mode === 'create'}
			<div><label class="w-choice"><input class="w-check" type="checkbox" bind:checked={autoBranchOnUpload} disabled={creating} /><span>{$_('lconn.auto_branch_title')}<small>{$_('lconn.auto_branch_hint')}</small></span></label></div>
		{/if}
	</form>
	{#if error}<Notice title={error} />{/if}
	{#snippet footer()}<button type="button" class="w-btn w-btn--quiet" disabled={creating} onclick={onClose}>{$_('common.cancel')}</button><button type="submit" form="lore-connect-form" class="w-btn w-btn--primary" disabled={creating}>{submitLabel()}</button>{/snippet}
</LoreDialog>

<style>
	fieldset { display: grid; gap: 10px; margin: 0; padding: 0; border: 0; }
	small { display: block; color: var(--w-mute); font: var(--w-t-small); }
</style>
