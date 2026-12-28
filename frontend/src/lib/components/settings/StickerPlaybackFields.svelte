<script lang="ts">
	import { onMount } from 'svelte';
	import { _ as t } from '$lib/i18n';
	import { maxStickerBytes, stickerWav, webpAnimation, withPlayback } from '$lib/stickers/webp';
	import Icon from '../ui/Icon.svelte';
	import Segmented from '../ui/Segmented.svelte';

	let { file, disabled, onchange }: {
		file: File;
		disabled: boolean;
		onchange: (original: File, upload: File | null) => void;
	} = $props();
	let source: Uint8Array | undefined;
	let input = $state<HTMLInputElement>();
	let loops = $state<number>();
	let track = $state.raw<Uint8Array<ArrayBuffer>>();
	let preview = $state('');
	let error = $state('');
	let reading = $state(false);
	let active = true;
	const options = $derived([
		{ value: 'once', label: $t('expressions.once') },
		{ value: 'loop', label: $t('expressions.loop') }
	]);

	onMount(() => {
		void file.arrayBuffer().then(buffer => {
			if (!active) return;
			source = new Uint8Array(buffer);
			const animation = webpAnimation(source);
			loops = animation?.loops;
			track = animation?.track;
			onchange(file, file);
		}, () => { if (active) error = $t('expressions.unavailable'); });
		return () => { active = false; };
	});

	$effect(() => {
		if (!track) { preview = ''; return; }
		const url = URL.createObjectURL(new Blob([track], { type: 'audio/wav' }));
		preview = url;
		return () => URL.revokeObjectURL(url);
	});

	function rebuild() {
		if (!source || loops === undefined) return;
		error = '';
		try {
			const data = withPlayback(source, loops, track);
			onchange(file, new File([data], file.name, { type: 'image/webp' }));
		} catch {
			error = $t('expressions.pair_too_large');
			onchange(file, null);
		}
	}

	async function chooseTrack() {
		if (!input) return;
		const choice = input.files?.[0];
		input.value = '';
		if (!choice || reading || disabled) return;
		reading = true;
		onchange(file, null);
		try {
			const wav = choice.size <= maxStickerBytes ? stickerWav(new Uint8Array(await choice.arrayBuffer())) : undefined;
			if (!active) return;
			if (!wav) throw new Error('Invalid WAV');
			track = wav;
			rebuild();
		} catch {
			if (active) { track = undefined; error = $t('expressions.track_invalid'); }
		} finally { reading = false; }
	}
</script>

{#if loops !== undefined}
	<div class="playback-fields">
		<Segmented {options} label={$t('expressions.playback')} value={loops === 1 ? 'once' : loops === 0 ? 'loop' : ''}
			disabled={disabled || reading} onchange={value => { loops = value === 'once' ? 1 : 0; rebuild(); }} />
		<input hidden type="file" accept=".wav,audio/wav,audio/x-wav" bind:this={input} onchange={chooseTrack} />
		<button type="button" class="w-btn" disabled={disabled || reading} onclick={() => input?.click()}>
			<Icon name="speaker" size={16} />{$t(track ? 'expressions.track_change' : 'expressions.track_add')}
		</button>
		{#if track || error}
			<button type="button" class="w-btn" disabled={disabled || reading} onclick={() => { track = undefined; rebuild(); }}>
				{$t('expressions.track_remove')}
			</button>
		{/if}
		{#if preview}<audio controls preload="none" src={preview} aria-label={$t('expressions.track_preview')}></audio>{/if}
		<p>{$t('expressions.track_hint')}</p>
	</div>
{/if}
{#if error}<p role="alert">{error}</p>{/if}

<style>
	.playback-fields { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-block: 12px; }
	audio { display: block; width: min(100%, 320px); height: 40px; }
	p { flex-basis: 100%; margin: 0; color: var(--w-mute); font: var(--w-t-caption); }
	[role='alert'] { color: var(--w-text); }
	@media (pointer: coarse) { .w-btn { min-height: 44px; } }
</style>
