<script lang="ts">
	/**
	 * Settings › Admin, under guest access: may guests use a picture and banner of their own (the
	 * owner's switch), and the picture and banner a guest without one is shown with (owner or admin).
	 */
	import { onMount } from 'svelte';
	import { _ as t } from '$lib/i18n';
	import { getAuthToken } from '$lib/authSession';
	import { getAdminPolicy, saveAdminPolicy } from '$lib/api';
	import { guestMediaUrlProblem, readGuestImagesAllowed, readGuestMedia, type GuestMedia } from '$lib/guestProfileImages';
	import Switch from '../ui/Switch.svelte';

	let { role }: { role?: string | null } = $props();
	const isOwner = $derived(role === 'owner');

	let loadState = $state<'loading' | 'ready' | 'error'>('loading');
	let saving = $state(false);
	let allowed = $state(false);
	let saved = $state<GuestMedia>({ avatarUrl: '', bannerUrl: '' });
	let draft = $state<GuestMedia>({ avatarUrl: '', bannerUrl: '' });
	let note = $state<{ text: string; error: boolean } | null>(null);

	const badAvatar = $derived(guestMediaUrlProblem(draft.avatarUrl));
	const badBanner = $derived(guestMediaUrlProblem(draft.bannerUrl));
	const changed = $derived(draft.avatarUrl.trim() !== saved.avatarUrl || draft.bannerUrl.trim() !== saved.bannerUrl);

	async function load(): Promise<void> {
		const token = getAuthToken();
		loadState = 'loading';
		try {
			if (!token) throw new Error('not signed in');
			const [images, media] = await Promise.all([
				getAdminPolicy<unknown>(token, 'guest_profile_images'),
				getAdminPolicy<unknown>(token, 'guest_default_media')
			]);
			allowed = readGuestImagesAllowed(images.config);
			saved = readGuestMedia(media.config);
			draft = { ...saved };
			loadState = 'ready';
		} catch (error) {
			console.warn('[Admin] guest picture settings did not load:', error);
			loadState = 'error';
		}
	}

	async function saveAllowed(on: boolean): Promise<void> {
		const token = getAuthToken();
		if (!token || !isOwner || saving) return;
		const previous = allowed;
		allowed = on;
		saving = true;
		note = null;
		try {
			allowed = readGuestImagesAllowed(await saveAdminPolicy<unknown>(token, 'guest_profile_images', { guestImagesAllowed: on }));
			note = { text: $t(allowed ? 'ast.guest_images_saved_on' : 'ast.guest_images_saved_off'), error: false };
		} catch (error) {
			console.warn('[Admin] guest picture switch was not saved:', error);
			allowed = previous;
			note = { text: $t('ast.guest_media_not_saved'), error: true };
		} finally {
			saving = false;
		}
	}

	async function saveMedia(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		const token = getAuthToken();
		if (!token || saving || badAvatar || badBanner || !changed) return;
		saving = true;
		note = null;
		try {
			saved = readGuestMedia(await saveAdminPolicy<unknown>(token, 'guest_default_media', {
				avatarUrl: draft.avatarUrl.trim(), bannerUrl: draft.bannerUrl.trim()
			}));
			draft = { ...saved };
			note = { text: $t('ast.guest_media_saved'), error: false };
		} catch (error) {
			console.warn('[Admin] generic guest picture was not saved:', error);
			note = { text: $t('ast.guest_media_not_saved'), error: true };
		} finally {
			saving = false;
		}
	}

	onMount(() => void load());
</script>

{#if loadState === 'ready'}
	<div class="w-srow">
		<div class="w-srow__text">
			<p class="w-srow__label" id="guest-images-label">{$t('ast.guest_images_label')}</p>
			<p class="w-srow__hint" id="guest-images-hint">{$t('ast.guest_images_hint')}{#if !isOwner}{' '}{$t('ast.guest_images_owner_only')}{/if}</p>
		</div>
		<div class="w-srow__control">
			<Switch labelledby="guest-images-label" describedby="guest-images-hint" checked={allowed} disabled={!isOwner || saving} onchange={(on) => void saveAllowed(on)} />
		</div>
	</div>
	<form class="guest-media" onsubmit={saveMedia} novalidate>
		<p class="w-srow__hint" id="guest-media-hint">{$t('ast.guest_media_hint')}</p>
		{#each [{ key: 'avatarUrl' as const, label: 'ast.guest_avatar_url', bad: badAvatar }, { key: 'bannerUrl' as const, label: 'ast.guest_banner_url', bad: badBanner }] as input (input.key)}
			<label class="guest-media__label" for="guest-media-{input.key}">{$t(input.label)}</label>
			<input
				id="guest-media-{input.key}"
				class="w-field"
				type="text"
				inputmode="url"
				autocomplete="off"
				spellcheck="false"
				placeholder="https://"
				aria-invalid={input.bad}
				aria-describedby={input.bad ? `guest-media-${input.key}-bad` : 'guest-media-hint'}
				bind:value={draft[input.key]}
			/>
			{#if input.bad}<p class="guest-media__note is-error" id="guest-media-{input.key}-bad">{$t('ast.guest_media_invalid')}</p>{/if}
		{/each}
		<button type="submit" class="w-btn w-btn--sm guest-media__save" disabled={saving || !changed || badAvatar || badBanner}>{$t('common.save')}</button>
	</form>
{:else if loadState === 'loading'}
	<p class="guest-media__note" role="status">{$t('ast.guest_media_loading')}</p>
{:else}
	<p class="guest-media__note is-error" role="alert">{$t('ast.guest_media_failed')} <button type="button" class="w-btn w-btn--sm" onclick={load}>{$t('common.retry')}</button></p>
{/if}
{#if note}
	<p class="guest-media__note" class:is-error={note.error} role={note.error ? 'alert' : 'status'}>{note.text}</p>
{/if}

<style>
	.guest-media {
		display: grid;
		gap: 8px;
		padding: 12px 0 16px;
	}
	.guest-media__label {
		color: var(--w-text);
		font: var(--w-t-small);
	}
	.guest-media__save {
		justify-self: start;
		margin-top: 4px;
	}
	.guest-media__note {
		margin: 4px 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.guest-media__note.is-error {
		color: var(--w-danger);
	}
</style>
