<script lang="ts">
	/*
		Root mount for the visual effects a person can switch on. Everyone passes through here and
		almost nobody has one on, so the moving background, the living picture of a look and the pointer
		effect are downloaded only once they are wanted. After that they stay mounted and follow their own settings.
		The CRT filter is small and works on the whole composed page, so it is always here.
	*/
	import { onMount, type Component } from 'svelte';
	import { page } from '$app/state';
	import { currentTheme } from '$lib/theme/themeStore';
	import CRTPostProcess from './CRTPostProcess.svelte';
	import { FEELER_SETTINGS_EVENT, FEELER_STORAGE_KEY, readFeelerSettings } from './mouseFeelerConfig';

	let Ambient = $state.raw<Component | null>(null);
	let Scene = $state.raw<Component | null>(null);
	let Feeler = $state.raw<Component | null>(null);

	/** These pages lie over the moving background and the living picture: nobody would see them. */
	const covered = $derived(['/opening', '/privacy', '/terms'].includes(page.route.id ?? ''));

	const wantsAmbient = $derived(!covered && Boolean($currentTheme.ambient?.effect && $currentTheme.ambient.effect !== 'none'));

	const wantsScene = $derived(!covered && Boolean($currentTheme.look && !$currentTheme.look.still));

	// An effect that cannot be downloaded is an effect that is not shown; the next change tries again.
	const skip = (error: unknown) => console.warn('[effects] could not be loaded', error);

	$effect(() => {
		if (wantsAmbient && !Ambient) void import('./AmbientBackground.svelte').then((module) => (Ambient = module.default), skip);
	});

	$effect(() => {
		if (wantsScene && !Scene) void import('./LookScene.svelte').then((module) => (Scene = module.default), skip);
	});

	onMount(() => {
		const consider = () => {
			if (!Feeler && readFeelerSettings().enabled) void import('./MouseFeeler.svelte').then((module) => (Feeler = module.default), skip);
		};
		const considerStorage = (event: StorageEvent) => {
			if (event.key === FEELER_STORAGE_KEY || event.key === null) consider();
		};
		consider();
		window.addEventListener(FEELER_SETTINGS_EVENT, consider);
		window.addEventListener('storage', considerStorage);
		return () => {
			window.removeEventListener(FEELER_SETTINGS_EVENT, consider);
			window.removeEventListener('storage', considerStorage);
		};
	});
</script>

{#if Scene && !covered}<Scene />{/if}
{#if Ambient && !covered}<Ambient />{/if}
{#if Feeler}<Feeler />{/if}
<CRTPostProcess />
