<script lang="ts">
	/** Admin › Storage: how much of the free disk the files of one person can take up. The owner changes it; admins see it. */
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { getAdminPolicy, saveAdminPolicy } from '$lib/api/admin';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { getAuthToken } from '$lib/authSession';
	import { readShare, shareTyped, USUAL_SHARE } from '$lib/diskShare';
	import { activeServerUrl } from '$lib/serverUrl';
	import { currentUser } from '$lib/socket';
	import { saveFailure } from './uploadLinksRow';

	const uid = $props.id();
	let view = $state<'loading' | 'ready' | 'failed'>('loading');
	let saved = $state.raw({ percent: USUAL_SHARE, damaged: false });
	/** What the field holds: a number, or null while it is empty. */
	let typed = $state<number | null>(USUAL_SHARE);
	let saving = $state(false);
	let note = $state<{ key: string; error: boolean } | null>(null);
	let epoch = 0;
	let mounted = false;

	const isOwner = $derived($currentUser?.highestRole === 'owner');
	const wrong = $derived(shareTyped(typed) === null);

	/** `keep`: what is typed and not saved stays. */
	async function load(keep = false): Promise<void> {
		const ticket = ++epoch;
		const server = $activeServerUrl;
		try {
			await ensureFreshAccessToken(server);
			// Requests go to the open server: this one's token must not reach another.
			if (ticket !== epoch || server !== $activeServerUrl) return;
			const token = getAuthToken(server);
			if (!token) throw new Error('signed out');
			const found = await getAdminPolicy<unknown>(token, 'upload_share');
			if (ticket !== epoch) return;
			saved = readShare(found.config);
			if (!keep) typed = saved.percent;
			view = 'ready';
		} catch (error) {
			if (ticket !== epoch) return;
			console.warn('[Admin] the share of the disk could not be loaded:', error);
			view = 'failed';
		}
	}

	onMount(() => { mounted = true; void load(); return () => { mounted = false; epoch += 1; }; });

	async function save(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		if (!isOwner || saving || wrong || (typed === saved.percent && !saved.damaged)) return;
		const server = $activeServerUrl, percent = typed;
		saving = true;
		note = null;
		let result = { key: 'policy_switch.saved', error: false };
		try {
			await ensureFreshAccessToken(server);
			if (!mounted || server !== $activeServerUrl) return;
			const token = getAuthToken(server);
			if (!token) throw new Error('signed out');
			await saveAdminPolicy(token, 'upload_share', { percent });
		} catch (error) {
			result = { key: saveFailure(error) === 'refused' ? 'policy_switch.refused' : 'disk_share.unsure', error: true };
		}
		if (server === $activeServerUrl) await load(result.error);
		saving = false;
		note = result;
	}
</script>

<section class="sc-panel" id="disk-share" aria-labelledby="{uid}-title" aria-busy={view === 'loading' || saving}>
	<h3 id="{uid}-title">{$_('disk_share.title')}</h3>
	<p id="{uid}-hint">{$_('disk_share.hint')}</p>
	{#if view === 'loading'}
		<p role="status">{$_('policy_switch.loading')}</p>
	{:else if view === 'failed'}
		<p class="is-error" role="alert">
			{$_('policy_switch.load_failed')}
			<button type="button" class="w-btn w-btn--sm" onclick={() => void load()}>{$_('common.retry')}</button>
		</p>
	{:else}
		{#if saved.damaged}<p class="is-error" role="alert">{$_('disk_share.damaged', { values: { usual: USUAL_SHARE } })}</p>{/if}
		<form onsubmit={save} novalidate>
			<label for="{uid}-percent">{$_('disk_share.label')}</label>
			<div class="field">
				<input class="w-field" id="{uid}-percent" type="number" inputmode="numeric" min="1" max="100" step="1" bind:value={typed}
					aria-invalid={wrong} aria-describedby="{uid}-hint {uid}-range" disabled={!isOwner || saving} />
				{#if isOwner}<button type="submit" class="w-btn w-btn--sm" disabled={saving || wrong || (typed === saved.percent && !saved.damaged)}>{$_('common.save')}</button>{/if}
			</div>
			<p id="{uid}-range" class:is-error={wrong}>{$_('disk_share.range', { values: { usual: USUAL_SHARE } })}</p>
		</form>
		{#if !isOwner}<p>{$_('policy_switch.owner_only')}</p>{/if}
	{/if}
	{#if saving}<p role="status">{$_('policy_switch.saving')}</p>
	{:else if note}<p class:is-error={note.error} role={note.error ? 'alert' : 'status'}>{$_(note.key)}</p>{/if}
</section>

<style>
	p { margin: 0; max-width: 68ch; color: var(--w-mute); font: var(--w-t-small); overflow-wrap: anywhere; text-wrap: pretty; }
	form { display: grid; gap: 6px; }
	label { color: var(--w-text); font: var(--w-t-ui); }
	.field { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
	input { width: 96px; }
	.is-error { color: var(--w-danger); }
	@media (max-width: 640px) { input, .field > button { min-height: 44px; } }
</style>
