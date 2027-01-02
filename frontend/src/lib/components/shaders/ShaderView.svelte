<!--
	A shader that somebody posted: it plays after one press, with a slider for everything its maker left open.
	It can lie on a ball, a plane, a cube or a model of the same message or room, and that is turned by hand.
	One that was made as a graph shows that too, when it is big: the boxes, and each slider in its own.
	What is turned here is only for the one who turns it. Reading and drawing load with the press.
-->
<script lang="ts">
	import { onDestroy, tick, untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { copyToClipboard } from '$lib/shareToChannel';
	import { toast } from '$lib/toast';
	import { accessibilityReducedMotion } from '$lib/accessibility';
	import Icon from '../ui/Icon.svelte';
	import Select from '../ui/Select.svelte';
	import ShaderKnobs from './ShaderKnobs.svelte';
	import { knobLabel, ownPictureNames, valuesAsText } from '$lib/shaders/knobWords';
	import type { Graph, Lines } from '$lib/shaders/graph/graph';
	import type { Knob, Trouble, ShaderPlan } from '$lib/shaders/plan';
	import type { Beside, KnobValues } from '$lib/shaders/shaderFile';
	import type { ShaderPlayer } from '$lib/shaders/shaderPlayer';
	import { OWN_THINGS, type Mesh, type OwnThing } from '$lib/shaders/things';
	import type { Look } from '$lib/shaders/thingStage';

	interface Props {
		src: string;
		name: string;
		/** Pictures of the same post: the first one goes where the shader wants one. */
		pictures?: Beside[];
		/** Models of the same post, and how to find those of the room. Both only to pick from: none is fetched before. */
		models?: Beside[];
		roomModels?: (used: string) => Beside[];
		/** What it lies on: `flat`, one of ours, or the address of a model. */
		on?: string;
		/** Fills what it is in, with the sliders beside it. */
		big?: boolean;
		/** Plays at once: only after a press that asked for it. */
		now?: boolean;
		values?: KnobValues;
		onbig?: () => void;
	}
	let { src, name, pictures = [], models = [], roomModels = () => [], big = false, now = false, values = $bindable({}), on = $bindable(''), onbig }: Props = $props();

	type Stage = 'off' | 'coming' | 'on' | 'failed';
	let stage = $state<Stage>('off');
	let plan = $state.raw<ShaderPlan | null>(null);
	let trouble = $state.raw<Trouble | null>(null);
	let text = $state.raw('');
	let textShown = $state(false);
	let graph = $state.raw<Graph | null>(null);
	let graphShown = $state(true);
	/** Which box of the graph a line of the text comes from. */
	let boxes: Lines = [];
	let moving = $state(false);
	let all = $state(false);
	let picked = $state.raw<ReadonlyMap<string, string>>(new Map());
	let shape = $state(16 / 9);
	/** Each start gets a canvas of its own: one that was let go is of no more use. */
	let run = $state(0);
	let canvas = $state<HTMLCanvasElement>();
	let still = $state.raw<HTMLCanvasElement | null>(null);
	let box = $state<HTMLElement>();
	let lines = $state<HTMLElement>();
	let player: ShaderPlayer | null = null;
	const inRoom = $derived(plan ? roomModels(on) : []);
	/** What is drawn now lies on this. */
	let shows = $state('');
	let mesh: { of: string; is: Mesh } | null = null;
	/** Where it is looked at from, as long as it lies on the same thing. */
	let look: Look | null = null, looked = '';
	let coming: AbortController | null = null;
	let gone = false;
	/** When the graphics card was last taken away from it. */
	let takenAt = -Infinity;
	/** It was taken while nobody saw it, and begins again when somebody does. */
	let waits = false;
	let seen = true;

	const FEW = 4;
	const open = $derived(plan ? plan.knobs.filter((knob) => knob.kind !== 'picture' || pictures.length > 0 || big) : []);
	const shown = $derived(big || all ? open : open.slice(0, FEW));
	const turned = $derived(Object.keys(values).length > 0 || picked.size > 0);
	const choices = $derived(pictures.map((one, at) => ({ value: `post:${at}`, label: one.name })));
	const things = $derived(!plan ? [] : [
		...(plan.solid ? [] : [{ value: 'flat', label: $_('shader.on.flat') }]),
		...OWN_THINGS.map((value) => ({ value, label: $_(`shader.on.${value}`) })),
		...models.map(({ src: value, name: label }) => ({ value, label, group: $_('shader.on.post') })),
		...inRoom.map(({ src: value, name: label }) => ({ value, label, group: $_('shader.on.room') }))
	]);
	const drawn = $derived(big && graphShown && graph && graph.parts.length > 0 ? graph : null);
	const thing = $derived(plan !== null && on !== 'flat' && on !== '');
	const split = $derived.by(() => {
		const line = trouble?.line;
		const rows = text.replace(/\n$/, '').split('\n');
		return line ? { count: rows.length, before: rows.slice(0, line - 1).join('\n'), line: rows[line - 1] ?? '', after: rows.slice(line).join('\n') } : { count: rows.length, before: rows.join('\n'), line: null, after: '' };
	});

	function fail(what: Trouble) {
		const { line } = what, box = line ? boxes.findLast(({ from }) => from <= line) : undefined;
		trouble = box ? { ...what, box } : what;
		stage = 'failed';
		moving = false;
		player = null;
		if (line && !box) textShown = true;
		void tick().then(() => { const mark = lines?.querySelector<HTMLElement>('mark'); if (mark && lines) lines.scrollTop = mark.offsetTop - lines.clientHeight / 2; });
	}

	/** A card that went away is asked once more by itself: after a sleep or a new driver it is there again. Not twice in a minute. */
	function dropped(what: Trouble) {
		if (performance.now() - takenAt < 60_000) return fail(what);
		takenAt = performance.now();
		player = null;
		stage = 'off';
		waits = true;
		see();
	}
	/** Another one that somebody started meanwhile keeps its place. */
	async function resume() {
		waits = false;
		const { onePlays } = await import('$lib/shaders/play');
		if (!gone && stage === 'off' && !onePlays()) void start(false, moving, true);
	}

	/** The first press. Where less motion is wanted it shows a still picture, and the next press moves it. */
	async function start(quiet = false, moves = !calm(), yields = false) {
		if (stage === 'coming' || stage === 'on') return;
		stage = 'coming';
		waits = false;
		trouble = null;
		const mine = ++run;
		const late = () => gone || mine !== run;
		try {
			const play = await import('$lib/shaders/play');
			if (!plan) {
				const work = await play.readWork(await play.shaderText(src, name), name);
				if (late()) return;
				({ graph, text, lines: boxes } = work);
				if (work.reading.trouble) return fail(work.reading.trouble);
				plan = work.reading.plan;
				shape = plan.wide ? 16 / 9 : 1;
			}
			if (quiet && play.tooHeavy.has(src)) return fail({ why: 'heavy' });
			if (!on || (on === 'flat' && plan.solid)) on = home(plan);
			const place = shows = on, lies = place === 'flat' ? null : await meshOf(play, place);
			if (late()) return;
			if (lies) shape = 4 / 3;
			if (looked !== place) { look = null; looked = place; }
			await tick();
			if (late() || !canvas) return;
			const chosen = plan;
			const one = player = new play.ShaderPlayer(canvas, chosen, {
				room: () => (box?.clientWidth ?? 480) * Math.min(2, devicePixelRatio || 1),
				most: big ? 1920 : 960,
				frames: 60,
				thing: lies && box ? { mesh: lies, look: look ??= play.firstLook(place === 'plane'), ground: play.colorParts(getComputedStyle(box).backgroundColor) } : undefined,
				ontrouble: (what) => { if (what.why === 'heavy') play.tooHeavy.add(src); if (!late()) (what.why === 'taken' ? dropped : fail)(what); },
				onshown: () => { play.tooHeavy.delete(src); if (!late()) { stage = 'on'; still = null; } },
				onstopped: (last) => { if (!late()) { still = last; stage = 'off'; moving = false; player = null; } }
			});
			const accent = getComputedStyle(canvas).color.match(/[\d.]+/g)?.slice(0, 3).map(Number);
			if (accent && /^rgb/.test(getComputedStyle(canvas).color)) one.setAccent(accent.map((part) => part / 255));
			one.set($state.snapshot(values));
			for (const [place, which] of wantedPictures(chosen)) await hang(one, place, which, chosen);
			if (late() || (yields && play.onePlays())) return one.stop();
			shape = one.shape;
			moving = moves;
			await one.begin(moving);
			see();
		} catch (error) {
			console.warn('[shader] not loaded', error);
			if (!late()) fail({ why: (error as { why?: Trouble['why'] } | null)?.why ?? 'not_loaded' });
		}
	}
	/** Files with these in their names are made to lie. */
	const LYING = /water|ocean|sea(?![a-z])|wave|pond|pool|puddle|lake|river|grass|meadow|terrain|ground|floor|road|sand|snow|carpet|agua|hierba/i;
	const home = (of: ShaderPlan) => (!of.solid ? 'flat' : LYING.test(name) ? 'plane' : 'ball');
	const isOwn = (place: string) => (OWN_THINGS as readonly string[]).includes(place);
	const modelAt = (place: string) => [...models, ...inRoom].find((one) => one.src === place);
	// A model that got covered or went away is neither named nor shown any longer.
	$effect(() => {
		if (!plan || !shows || shows === 'flat' || isOwn(shows) || modelAt(shows)) return;
		const place = home(plan);
		untrack(() => {
			shows = '';
			if (stage === 'on' || stage === 'coming') return void lay(place);
			on = place;
			still = null;
		});
	});
	async function meshOf(play: typeof import('$lib/shaders/play'), place: string): Promise<Mesh> {
		if (mesh?.of === place) return mesh.is;
		if (isOwn(place)) return (mesh = { of: place, is: play.ownMesh(place as OwnThing) }).is;
		const model = modelAt(place), { signal } = coming = new AbortController();
		if (!model) throw new Error('that model is not here any more');
		const is = await (await import('$lib/shaders/modelThing')).modelMesh(model.src, model.name, signal);
		// Somebody picked another one meanwhile.
		signal.throwIfAborted();
		mesh = { of: place, is };
		return is;
	}
	/** Another thing needs another start: how it is drawn is settled then. */
	async function lay(place: string) {
		const before = on;
		++run;
		coming?.abort();
		player?.stop();
		player = null;
		still = null;
		stage = 'off';
		on = place;
		if (place === 'flat' || isOwn(place)) return start();
		// A model that does not come takes nothing away: it goes on with what was there.
		stage = 'coming';
		const mine = run;
		try {
			await meshOf(await import('$lib/shaders/play'), place);
		} catch (error) {
			if (gone || mine !== run) return;
			console.warn('[shader] no model', error);
			toast($_(`shader.trouble.${(error as { why?: string }).why ?? 'not_loaded'}`), { tone: 'error' });
			on = before;
		}
		if (gone || mine !== run) return;
		stage = 'off';
		await start();
	}
	/** The big one plays instead, so this one stops coming. */
	function grow() {
		if (stage === 'coming') { ++run; coming?.abort(); player?.stop(); player = null; stage = 'off'; }
		onbig?.();
	}
	const calm = () => $accessibilityReducedMotion || matchMedia('(prefers-reduced-motion: reduce)').matches;

	/** The picture that it paints over is the post's first one; a place that names noise keeps its noise. */
	function wantedPictures(of: ShaderPlan): [string, string][] {
		const places = of.knobs.filter((knob) => knob.kind === 'picture'), out: [string, string][] = [];
		// A picture with the name that the file has goes where the file says.
		const named = (knob: Knob) => (knob.kind === 'picture' && knob.file ? pictures.findIndex((one) => one.name.toLowerCase() === knob.file!.toLowerCase()) : -1);
		const taken = new Set(places.map(named));
		const free = () => pictures.findIndex((_one, at) => !taken.has(at)), give = (at: number) => { taken.add(at); return `post:${at}`; };
		if (of.sprite && pictures.length) out.push(['TEXTURE', picked.get('TEXTURE') ?? give(Math.max(0, free()))]);
		for (const knob of places) {
			const own = picked.get(knob.name);
			if (own) out.push([knob.name, own]);
			else if (named(knob) >= 0) out.push([knob.name, `post:${named(knob)}`]);
			else if (free() >= 0 && knob.kind === 'picture' && knob.open && !/noise|ruido|perlin|dissolve|mask|flow/i.test(knob.name)) out.push([knob.name, give(free())]);
		}
		return out;
	}
	async function hang(on: ShaderPlayer, place: string, which: string, of: ShaderPlan) {
		const from = which.startsWith('post:') ? pictures[Number(which.slice(5))] : null;
		if (!from) { on.setPicture(place, which as never); return; }
		const play = await import('$lib/shaders/play');
		try { on.setPicture(place, await play.shaderPicture(from.src, of.topDown)); } catch (error) { console.warn('[shader] a picture did not come', error); }
		if (player === on) shape = on.shape;
	}

	function turn(knob: string, value: number[]) { values = { ...values, [knob]: value }; if (player) player.set($state.snapshot(values)); else void start(); }
	function pick(place: string, which: string) { picked = new Map(picked).set(place, which); if (player && plan) void hang(player, place, which, plan); else void start(); }
	function back() {
		values = {};
		picked = new Map();
		player?.set({});
		if (!player || !plan) return;
		const wanted = new Map(wantedPictures(plan));
		for (const knob of plan.knobs) if (knob.kind === 'picture') void hang(player, knob.name, wanted.get(knob.name) ?? knob.own, plan);
	}
	async function copy() {
		if (!plan) return;
		await copyToClipboard(valuesAsText(plan.knobs, values));
		toast($_('shader.copied'), { tone: 'info' });
	}
	function press() {
		if (stage !== 'on') return void start();
		moving = !moving;
		if (moving) player?.play(); else player?.pause();
	}
	/** What can stand in a box that holds a picture. */
	const choicesFor = (knob: Knob) => [...choices, ...ownPictureNames(knob).map((value) => ({ value, label: $_(`shader.picture.${value}`) }))];
	const see = () => {
		player?.rest(!seen || document.hidden);
		if (waits && seen && !document.hidden) void resume();
	};
	/** Fingers and the mouse button that hold the thing, and where they were. */
	const held = new Map<number, { x: number; y: number }>();
	function hold(event: PointerEvent) {
		if (!thing || stage !== 'on' || event.button !== 0 || (event.target as Element).closest('button')) return;
		held.set(event.pointerId, { x: event.clientX, y: event.clientY });
		box?.setPointerCapture(event.pointerId);
	}
	function drag(event: PointerEvent) {
		const from = held.get(event.pointerId);
		if (!from || !player || !box) return;
		const to = { x: event.clientX, y: event.clientY }, [other] = [...held].filter(([id]) => id !== event.pointerId).map(([, place]) => place);
		if (other && big) player.near(Math.hypot(to.x - other.x, to.y - other.y) / Math.max(1, Math.hypot(from.x - other.x, from.y - other.y)));
		else if (!other) player.turn(((to.x - from.x) / box.clientWidth) * Math.PI, ((to.y - from.y) / box.clientHeight) * Math.PI);
		held.set(event.pointerId, to);
		look = player.look;
	}
	const TURNS: Record<string, [number, number]> = { ArrowLeft: [0.15, 0], ArrowRight: [-0.15, 0], ArrowUp: [0, 0.15], ArrowDown: [0, -0.15] };
	function keys(event: KeyboardEvent) {
		if (!thing || !player || event.target !== box || event.ctrlKey || event.metaKey || event.altKey) return;
		const turned = TURNS[event.key];
		if (turned) player.turn(...turned); else if (event.key === '+' || event.key === '=') player.near(1.15); else if (event.key === '-') player.near(1 / 1.15); else return;
		event.preventDefault();
		look = player.look;
	}
	/** In the chat the wheel moves the chat. */
	function wheel(event: WheelEvent) {
		if (!thing || !big || !player) return;
		event.preventDefault();
		player.near(Math.exp(-event.deltaY * (event.deltaMode ? 0.05 : 0.0015)));
		look = player.look;
	}
	function point(event: PointerEvent, pressed: boolean) {
		drag(event);
		if (!canvas || !player || thing) return;
		const at = canvas.getBoundingClientRect();
		player.point((event.clientX - at.left) / at.width, 1 - (event.clientY - at.top) / at.height, pressed);
	}

	$effect(() => {
		const on = box;
		if (!on) return;
		const watch = new IntersectionObserver((all) => { seen = all.at(-1)!.isIntersecting; see(); });
		watch.observe(on);
		document.addEventListener('visibilitychange', see);
		return () => { watch.disconnect(); document.removeEventListener('visibilitychange', see); };
	});
	$effect(() => { if (now) untrack(() => void start(true)); });
	onDestroy(() => { gone = true; coming?.abort(); player?.stop(); });
	const keep = (node: HTMLElement, picture: HTMLCanvasElement) => { node.replaceChildren(picture); };
</script>

<div class="shader" class:shader--big={big} class:shader--graph={drawn} class:shader--plain={!open.length} style="--shape: {shape}">
	<!-- svelte-ignore a11y_no_static_element_interactions, a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions (the pointer moves what is drawn, and the arrow keys do the same) -->
	<div class="stage" class:stage--thing={thing && stage === 'on'} class:stage--failed={stage === 'failed'} bind:this={box} data-shader-stage={stage}
		role={thing ? 'group' : undefined} aria-label={thing ? $_('shader.turn') : undefined} tabindex={thing && stage === 'on' ? 0 : undefined} data-own-arrows={thing ? '' : undefined} title={thing && stage === 'on' ? $_('shader.turn') : undefined}
		onkeydown={keys} onwheel={wheel} onpointercancel={(event) => held.delete(event.pointerId)}
		onpointermove={(event) => point(event, event.buttons > 0)} onpointerdown={(event) => { hold(event); point(event, event.button === 0); }} onpointerup={(event) => { point(event, false); held.delete(event.pointerId); }}>
		{#key run}<canvas bind:this={canvas} class:waiting={stage !== 'on'}>{name}</canvas>{/key}
		{#if still}{#key still}<div class="still" use:keep={still}></div>{/key}{/if}
		{#if stage === 'off'}
			<button type="button" class="start" onclick={() => void start()} aria-label={$_('shader.play_named', { values: { name } })}><span class="start__sign"><Icon name="play" size={22} /></span></button>
		{:else if stage === 'coming'}
			<p class="word" role="status">{$_('common.loading')}</p>
		{:else if stage === 'failed' && trouble}
			<div class="word word--failed" role="alert">
				<b>{$_(`shader.trouble.${trouble.why}`, { values: { word: trouble.word ?? '' } })}</b>
				{#if trouble.box}<span>{$_('shader.in_box', { values: { box: trouble.box.title } })}</span>
				{:else if trouble.line}<span>{$_('shader.line', { values: { line: trouble.line } })}</span>{/if}
				{#if trouble.why === 'heavy' || trouble.why === 'taken' || trouble.why === 'not_loaded'}<button type="button" class="w-btn w-btn--sm" onclick={() => void start()}>{$_(trouble.why === 'heavy' ? 'shader.try_anyway' : 'common.retry')}</button>{/if}
			</div>
		{/if}
	</div>

	<div class="side">
		<div class="acts">
			{#if stage === 'on'}<button type="button" class="w-ibtn" onclick={press} aria-label={$_(moving ? 'shader.pause' : 'shader.play')} title={$_(moving ? 'shader.pause' : 'shader.play')}><Icon name={moving ? 'pause' : 'play'} /></button>{/if}
			{#if open.length && stage !== 'failed'}
				<button type="button" class="w-ibtn" disabled={!turned} onclick={back} aria-label={$_('shader.back')} title={$_('shader.back')}><Icon name="undo" /></button>
				<button type="button" class="w-ibtn" disabled={!open.some((knob) => knob.kind !== 'picture')} onclick={() => void copy()} aria-label={$_('shader.copy')} title={$_('shader.copy')}><Icon name="copy" /></button>
			{/if}
			{#if big && graph?.parts.length}<button type="button" class="w-ibtn" aria-pressed={graphShown} onclick={() => (graphShown = !graphShown)} aria-label={$_('shader.graph')} title={$_('shader.graph')}><Icon name="branch" /></button>{/if}
			{#if text}<button type="button" class="w-ibtn" aria-pressed={textShown} onclick={() => (textShown = !textShown)} aria-label={$_('shader.text')} title={$_('shader.text')}><Icon name="code" /></button>{/if}
			{#if onbig}<button type="button" class="w-ibtn" onclick={grow} aria-label={$_('shader.big')} title={$_('shader.big')}><Icon name="expand" /></button>{/if}
		</div>
		{#if onbig && graph?.parts.length}<button type="button" class="w-btn w-btn--sm to-graph" onclick={grow}><Icon name="branch" size={16} />{$_('shader.graph_show')}</button>{/if}
		{#if things.length && (stage !== 'failed' || trouble?.why.startsWith('model'))}
			<div class="on">
				<span class="on__name">{$_('shader.on.label')}</span>
				<Select ariaLabel={$_('shader.on.label')} options={things} value={on} onchange={(place: string) => void lay(place)} />
			</div>
		{/if}
		{#if open.length && stage !== 'failed'}
			{#if plan?.sprite && pictures.length > 1}
				<ShaderKnobs knobs={[{ kind: 'picture', name: 'TEXTURE', label: $_('shader.picture_over'), own: 'sprite', open: true, colors: false, clamp: true, sharp: false }]} {values} onturn={turn} picked={new Map([['TEXTURE', picked.get('TEXTURE') ?? 'post:0']])} pictures={choices} onpick={pick} />
			{/if}
			<ShaderKnobs knobs={shown} {values} onturn={turn} picked={new Map([...(plan ? wantedPictures(plan) : []), ...picked])} pictures={choices} onpick={pick} />
			{#if shown.length < open.length}<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={() => (all = true)}>{$_('shader.all_knobs', { values: { count: open.length } })}</button>{/if}
		{/if}
		{#if plan?.leftOut.includes('light')}<p class="hint">{$_('shader.without_light')}</p>{/if}
		{#if plan?.leftOut.includes('behind')}<p class="hint">{$_('shader.nothing_behind')}</p>{/if}
		{#if textShown && text}
			<!-- svelte-ignore a11y_no_noninteractive_tabindex (it scrolls, so the keyboard has to get there) -->
			<div class="text" bind:this={lines} tabindex="0" data-own-arrows role="region" aria-label={$_('shader.text')}>
				<pre class="text__numbers" aria-hidden="true">{Array.from({ length: split.count }, (_one, at) => at + 1).join('\n')}</pre>
				<pre class="text__words">{split.before}{#if split.line !== null}{split.before ? '\n' : ''}<mark>{split.line || ' '}</mark>{split.after ? '\n' : ''}{split.after}{/if}</pre>
			</div>
		{/if}
	</div>
	{#if drawn}
		<div class="made">
			{#await import('./GraphView.svelte') then { default: GraphView }}
				<GraphView graph={drawn} knobs={stage === 'failed' ? [] : (plan?.knobs ?? [])} {values} onturn={turn} picked={new Map([...(plan ? wantedPictures(plan) : []), ...picked])} picturesFor={choicesFor} onpick={pick} wrong={trouble?.box?.id} />
			{/await}
		</div>
	{/if}
</div>

<style>
	.shader { display: grid; gap: 10px; width: 100%; max-width: 480px; min-width: 0; color: var(--w-text); }
	.stage { position: relative; display: grid; place-items: center; overflow: hidden; width: 100%; max-height: 420px; aspect-ratio: var(--shape); margin-inline: auto; border-radius: var(--radius-md); background: var(--w-sink); touch-action: pan-y; }
	.stage--thing { cursor: grab; }
	.stage--thing:active { cursor: grabbing; }
	.stage--thing:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	.shader--big .stage--thing { touch-action: none; }
	/* Words need less room than a picture. */
	.stage--failed { min-height: 130px; aspect-ratio: auto; }
	.stage--failed canvas { display: none; }
	canvas { display: block; width: 100%; height: 100%; object-fit: contain; color: var(--w-accent); }
	canvas.waiting { visibility: hidden; }
	.still { position: absolute; inset: 0; opacity: 0.6; }
	.still :global(canvas) { display: block; width: 100%; height: 100%; object-fit: contain; }
	.start { position: absolute; inset: 0; display: grid; place-items: center; margin: 0; padding: 0; border: 0; background: none; color: var(--w-text); cursor: pointer; }
	.start__sign { display: grid; place-items: center; width: 56px; height: 56px; border: var(--w-bw) solid var(--w-line-strong); border-radius: 50%; background: var(--w-bg); }
	.start:hover .start__sign { background: var(--w-raise); }
	.start:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; border-radius: var(--radius-md); }
	.word { position: absolute; margin: 0; padding: 16px; color: var(--w-mute); font: var(--w-t-small); text-align: center; }
	.word--failed { display: grid; justify-items: center; gap: 8px; color: var(--w-text); }
	.word--failed b { font: var(--w-t-label); text-wrap: balance; }
	.word--failed span { color: var(--w-mute); }
	.side { display: grid; align-content: start; gap: 10px; min-width: 0; }
	.acts { display: flex; gap: 2px; min-height: 32px; }
	.to-graph { justify-self: start; }
	.on { display: grid; grid-template-columns: auto minmax(0, 1fr); align-items: center; justify-items: end; gap: 12px; }
	.on__name { font: var(--w-t-small); }
	.hint { margin: 0; color: var(--w-mute); font: var(--w-t-small); }
	.text { display: flex; gap: 12px; overflow: auto; max-height: 260px; padding: 10px 12px; border: var(--w-bw) solid var(--w-line); border-radius: var(--radius-sm); background: var(--w-sink); }
	.text:focus-visible { outline: 2px solid var(--w-accent); }
	.text pre { margin: 0; padding: 0; border: 0; background: none; font: var(--w-t-mono); line-height: 1.5; white-space: pre; tab-size: 4; }
	.text__numbers { color: var(--w-faint); text-align: end; user-select: none; }
	.text mark { background: color-mix(in srgb, var(--w-danger) 24%, transparent); color: inherit; }

	.shader--big { grid-template-columns: minmax(0, 1fr) 300px; gap: 20px; max-width: none; height: 100%; container-type: size; }
	.shader--big .stage { align-self: center; justify-self: center; width: min(100%, 100cqh * var(--shape)); max-height: 100%; }
	.shader--big .side { overflow-y: auto; padding: 4px; }
	.shader--big .text { max-height: none; }
	@container (max-width: 760px) { .stage { flex: none; } }
	@media (max-width: 860px) {
		.shader--big { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); }
		.shader--big .stage { width: min(100%, 48cqh * var(--shape)); }
	}

	/* With its graph: the boxes get the room, and what they paint stands beside them, on a phone above them. */
	.shader--graph { grid-template-columns: minmax(0, 1fr) 340px; grid-template-rows: auto minmax(0, 1fr); gap: 12px 16px; }
	.made { grid-row: 1 / -1; grid-column: 1; min-width: 0; min-height: 0; }
	.shader--graph .stage { grid-row: 1; grid-column: 2; align-self: start; width: min(100%, 45cqh * var(--shape)); }
	.shader--graph .stage--failed { width: 100%; }
	.shader--graph .side { grid-row: 2; grid-column: 2; }
	@media (max-width: 860px) {
		.shader--graph { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto auto minmax(0, 1fr); gap: 6px; }
		.shader--graph .stage { grid-column: 1; width: min(100%, 32cqh * var(--shape)); }
		.shader--graph .side { grid-column: 1; max-height: 40cqh; padding: 0; }
		.made { grid-row: 3; }
		/* The sliders are in their boxes. The list is one press away. */
		.shader--graph .side > :global(:not(.acts, .text)) { display: none; }
	}
</style>
