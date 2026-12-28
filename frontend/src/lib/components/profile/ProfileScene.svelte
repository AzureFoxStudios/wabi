<!--
	The scenery behind a profile that wears a theme: the theme's picture, and its moving background drawn
	over it. The effect is an instance of its own, because the one in the registry belongs to the canvas
	behind the whole app and may be running there.
-->
<script lang="ts">
	import { frameGap, watchPresence } from '$lib/effects/presence';
	import type { AmbientEffect } from '$lib/effects/types';
	import type { Theme } from '$lib/theme/themeTypes';

	let { theme, moving }: { theme: Theme | null; moving: boolean } = $props();
	let canvas = $state<HTMLCanvasElement | null>(null);
	const ambient = $derived(theme?.ambient);

	async function run(target: HTMLCanvasElement, wanted: NonNullable<Theme['ambient']>, ground: Theme, gone: AbortSignal) {
		const [{ effectsRegistry }] = await Promise.all([import('$lib/effects/registry'), import('$lib/effects/built-in')]);
		const known = effectsRegistry.get(wanted.effect);
		const box = target.parentElement;
		if (gone.aborted || !known || !box) return;
		const effect = new (known.constructor as new () => AmbientEffect)();
		const config = {
			color: wanted.color || ground.colors.accentHex,
			color2: wanted.color2 || ground.colors.accentSecondaryHex,
			color3: wanted.color3 || ground.colors.modalBg,
			intensity: wanted.intensity ?? 0.3, size: wanted.size ?? 1, speed: wanted.speed ?? 1, scenery: Boolean(ground.look)
		};
		const fit = () => {
			const width = Math.max(1, box.clientWidth), height = Math.max(1, box.clientHeight), scale = Math.min(window.devicePixelRatio || 1, 1.5);
			target.width = Math.round(width * scale);
			target.height = Math.round(height * scale);
			target.getContext('2d')?.scale(scale, scale);
			effect.resize(width, height);
		};
		let frame = 0, last = performance.now();
		// The effects measure the window when they start; the profile is smaller, so it is fitted after that.
		effect.init(target, config);
		fit();
		const size = new ResizeObserver(fit);
		size.observe(box);
		const draw = (now: number) => {
			frame = requestAnimationFrame(draw);
			if (now - last < frameGap(effect.frameIntervalMs ?? 40, presence?.idle ?? false)) return;
			effect.render(Math.min(now - last, 100), config);
			last = now;
		};
		let presence: ReturnType<typeof watchPresence> | undefined;
		presence = watchPresence((visible) => {
			cancelAnimationFrame(frame);
			last = performance.now();
			if (visible) frame = requestAnimationFrame(draw);
		});
		gone.addEventListener('abort', () => {
			cancelAnimationFrame(frame);
			presence?.stop();
			size.disconnect();
			effect.destroy();
		});
	}

	$effect(() => {
		if (!canvas || !theme || !ambient || !moving || ambient.effect === 'none' || (ambient.intensity ?? 0.3) <= 0) return;
		const gone = new AbortController();
		void run(canvas, ambient, theme, gone.signal).catch((error) => console.warn('[Profile] the moving background did not start:', error));
		return () => gone.abort();
	});
</script>

<div class="pp-scene" aria-hidden="true">
	{#if theme && moving}
		{#key theme.id}<canvas bind:this={canvas}></canvas>{/key}
	{/if}
</div>
