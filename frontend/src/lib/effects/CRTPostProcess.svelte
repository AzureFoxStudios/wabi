<script lang="ts">
	/*
		The old monitor over the whole window. What each strength looks like, and why it is built this way: crtTube.ts.
		The page is bent by a filter on <body>; the lines, the shade and the rim are put next to <body>, so that they
		stay sharp and moving them does not mean bending the page again.
	*/
	import { onMount, untrack } from 'svelte';
	import { accessibilityReducedMotion } from '$lib/accessibility';
	import { getAuthToken } from '$lib/authSession';
	import { themeStore } from '$lib/theme/themeStore';
	import { BENDS_HERE, FLAT_RIM, TUBE_OFF, bendMap, bendMapLoaded, clampStrength, keepUp, rimPath, slipMap, tubeAt, tubeLevel } from './crtTube';

	const LOCAL_KEY = 'wabi-crt-distortion';
	const ROLL_MS = 9500;
	const RED = '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0';
	const GREEN_BLUE = '0 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 1 0';

	/** What somebody without an account chose on this device. */
	let local = $state(0);
	let systemReduced = $state(false);
	let width = $state(0);
	let height = $state(0);
	let scrolls = $state(false);
	/** The filter is in the page and its picture is loaded, so it can be put on. */
	let ready = $state(false);
	let bar = $state<HTMLElement>();
	let bandTop = $state(-9999);

	const stored = $derived($themeStore.themeAmbient?.state?.crtDistortion);
	const strength = $derived(clampStrength(typeof stored === 'number' ? stored : local));
	const on = $derived(strength > TUBE_OFF);
	const tube = $derived(tubeAt(strength));
	const moves = $derived(!systemReduced && !$accessibilityReducedMotion && $tubeLevel > 0);
	// A page longer than the window would be bent as one long sheet instead of as a screen.
	const fits = $derived(on && !scrolls && width > 0);
	const bends = $derived(fits && BENDS_HERE && $tubeLevel > 0);
	const parts = $derived(fits && $tubeLevel > 1 && tube.fringe > 0);
	const slips = $derived(fits && moves && $tubeLevel > 2 && tube.slip > 0);
	const bandHeight = $derived(Math.round(height * 0.14));
	const slipUrl = $derived(slips && bends ? slipMap(tube.slip) : '');
	const bent = $derived(bends && ready);
	const filtered = $derived(BENDS_HERE ? bent : parts || slips);
	const wide = $derived(tube.bend * (1 + (parts ? tube.fringe : 0)));

	onMount(() => {
		const readLocal = () => {
			try {
				local = getAuthToken() ? 0 : clampStrength(localStorage.getItem(LOCAL_KEY));
			} catch {
				local = 0;
			}
		};
		const storage = (event: StorageEvent) => {
			if (event.key === LOCAL_KEY) readLocal();
		};
		const query = window.matchMedia('(prefers-reduced-motion: reduce)');
		const motion = () => (systemReduced = query.matches);
		readLocal();
		motion();
		window.addEventListener('storage', storage);
		query.addEventListener('change', motion);
		return () => {
			window.removeEventListener('storage', storage);
			query.removeEventListener('change', motion);
		};
	});

	$effect(() => {
		if (!on) return;
		const measure = () => {
			width = document.body.offsetWidth;
			height = document.body.offsetHeight;
			scrolls = height > window.innerHeight + 2;
		};
		const observer = new ResizeObserver(measure);
		observer.observe(document.body);
		window.addEventListener('resize', measure);
		measure();
		return () => {
			observer.disconnect();
			window.removeEventListener('resize', measure);
		};
	});

	$effect(() => {
		if (!bends) return;
		let gone = false;
		void bendMapLoaded().then(() =>
			requestAnimationFrame(() => {
				if (!gone) ready = true;
			})
		);
		return () => {
			gone = true;
			ready = false;
		};
	});

	$effect(() => {
		if (!on) return;
		// Switched on again: whatever was too much last time gets another try.
		tubeLevel.set(3);
		document.documentElement.classList.add('wabi-crt-active');
		return () => {
			document.documentElement.classList.remove('wabi-crt-active');
			document.body.style.filter = '';
		};
	});

	// On <body> itself: a property of the root is handed down to every element, which is then worked out again.
	$effect(() => {
		if (!on) return;
		// The lines take light away; the picture gets as much back.
		document.body.style.filter = filtered
			? `url(#wabi-crt-tube) contrast(${1 + strength * 0.08}) saturate(${1 + strength * 0.12}) brightness(${1 + tube.lines * 0.4})`
			: '';
	});

	/** Looked at again when the slider adds a part, not when `keepUp` takes one away. */
	const asked = $derived(!on || scrolls ? 0 : tube.slip > 0 ? 3 : tube.fringe > 0 ? 2 : 1);
	$effect(() => {
		if (!asked) return;
		const watch = new AbortController();
		untrack(() => void keepUp(() => ({ slips, parts }), watch.signal));
		return () => watch.abort();
	});

	// The slipping band rides on the light bar that rolls down the screen.
	$effect(() => {
		if (!slips || !bar) return;
		const roll = bar;
		const screen = height;
		const timer = setInterval(() => {
			const at = Number(roll.getAnimations()[0]?.currentTime ?? 0) % ROLL_MS;
			bandTop = Math.round(screen * (1.36 * (at / ROLL_MS) - 0.18));
		}, 50);
		return () => clearInterval(timer);
	});

	function besideBody(node: HTMLElement) {
		document.documentElement.append(node);
		return { destroy: () => node.remove() };
	}
</script>

{#if on}
	<div hidden>
		<div
			class="crt"
			class:moves
			aria-hidden="true"
			use:besideBody
			style:--crt-lines={tube.lines}
			style:--crt-mask={tube.mask}
			style:--crt-shade={tube.shade}
			style:--crt-roll={tube.roll}
			style:--crt-dip={1 - tube.flicker}
			style:--crt-roll-time={`${ROLL_MS}ms`}
		>
			<div class="crt-screen">
				<div class="crt-shade"></div>
				<div class="crt-lines"></div>
			</div>
			{#if moves}<div class="crt-roll" bind:this={bar}></div>{/if}
			<svg class="crt-rim" {width} {height}>
				{#if bends}
					<defs>
						<filter id="wabi-crt-tube" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">
							<feImage href={bendMap()} x="0" y="0" {width} {height} preserveAspectRatio="none" result="glass" />
							{#if slips}
								<feImage href={slipUrl} x="0" y={bandTop} {width} height={bandHeight} preserveAspectRatio="none" result="band" />
								<feMerge result="map"><feMergeNode in="glass" /><feMergeNode in="band" /></feMerge>
							{:else}
								<feOffset in="glass" result="map" />
							{/if}
							<feDisplacementMap in="SourceGraphic" in2="map" scale={tube.bend * 2} xChannelSelector="R" yChannelSelector="G" result="near" />
							{#if parts}
								<feDisplacementMap in="SourceGraphic" in2="map" scale={wide * 2} xChannelSelector="R" yChannelSelector="G" result="far" />
								<feColorMatrix in="near" type="matrix" values={RED} result="red" />
								<feColorMatrix in="far" type="matrix" values={GREEN_BLUE} result="rest" />
								<feComposite in="red" in2="rest" operator="arithmetic" k1="0" k2="1" k3="1" k4="0" />
							{/if}
						</filter>
					</defs>
				{:else if filtered}
					<defs>
						<filter id="wabi-crt-tube" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB">
							{#if slips}
								<!-- Three strips, one inside the other, the inner one furthest: a slip with soft ends. -->
								{#each [0.3, 0.7, 1] as share, i (share)}
									<feOffset in="SourceGraphic" dx={-Math.round(tube.slip * tube.bend * share)} dy="0" x="0" y={bandTop + (i * bandHeight) / 6} {width} height={bandHeight * (1 - i / 3)} result="strip{i}" />
								{/each}
							{/if}
							<feMerge result="page">
								<feMergeNode in="SourceGraphic" />
								{#if slips}<feMergeNode in="strip0" /><feMergeNode in="strip1" /><feMergeNode in="strip2" />{/if}
							</feMerge>
							{#if parts}
								<feColorMatrix in="page" type="matrix" values={RED} result="red" />
								<feOffset in="red" dx={tube.fringe * 5} dy="0" result="aside" />
								<feColorMatrix in="page" type="matrix" values={GREEN_BLUE} result="rest" />
								<feComposite in="aside" in2="rest" operator="arithmetic" k1="0" k2="1" k3="1" k4="0" />
							{/if}
						</filter>
					</defs>
				{/if}
				<path class="crt-rim__edge" fill-rule="evenodd" d={rimPath(width, height, bent ? wide : tube.bend * FLAT_RIM, tube.corner)} />
			</svg>
		</div>
	</div>
{/if}

<style>
	:global(html.wabi-crt-active) {
		background: #000 !important;
	}

	.crt,
	.crt-screen,
	.crt-shade,
	.crt-lines,
	.crt-rim {
		position: absolute;
		inset: 0;
		pointer-events: none;
	}
	.crt {
		position: fixed;
		z-index: 2147483000;
		overflow: hidden;
		contain: strict;
	}

	.crt-shade {
		background: radial-gradient(ellipse at center, transparent 52%, rgb(0 0 0 / var(--crt-shade)) 100%);
	}
	/* The lines the beam draws, and the three colors of phosphor side by side. */
	.crt-lines {
		background:
			repeating-linear-gradient(to bottom, transparent 0 2px, rgb(0 0 0 / var(--crt-lines)) 2px 3px),
			repeating-linear-gradient(
				to right,
				rgb(255 60 60 / var(--crt-mask)) 0 1px,
				rgb(70 255 110 / var(--crt-mask)) 1px 2px,
				rgb(90 130 255 / var(--crt-mask)) 2px 3px
			);
	}
	.crt-roll {
		position: absolute;
		inset: -18% 0 auto;
		height: 14%;
		pointer-events: none;
		background: linear-gradient(to bottom, transparent, rgb(255 255 255 / var(--crt-roll)) 60%, transparent);
	}
	.crt-rim__edge {
		fill: #000;
		stroke: rgb(255 255 255 / 0.09);
		stroke-width: 1.5;
	}

	/* In small steps: each one means bending the page again. */
	.moves .crt-roll {
		animation: crt-roll var(--crt-roll-time) steps(190) infinite;
	}
	.moves .crt-screen {
		animation: crt-flicker 5.7s steps(1, end) infinite;
	}
	:global(html[data-covered]) :is(.crt-roll, .crt-screen) {
		animation-play-state: paused;
	}
	@keyframes crt-roll {
		to {
			transform: translateY(972%);
		}
	}
	@keyframes crt-flicker {
		0%,
		94.6%,
		97.8%,
		100% {
			opacity: 1;
		}
		94% {
			opacity: var(--crt-dip);
		}
		97.2% {
			opacity: calc((1 + var(--crt-dip)) / 2);
		}
	}
</style>
