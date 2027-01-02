<script lang="ts">
	/**
	 * Every picture of a call is a tile. They fill the room, a click makes one bigger, and a
	 * `<video>` never leaves its place in the page: only position and size change.
	 */
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { _ } from '$lib/i18n';
	import { bindMediaStream } from '$lib/mediaStreamBinding';
	import { watchCameraFrames } from '$lib/cameraFrames';
	import { inkFor } from '$lib/theme/identity';
	import { cameraShows, PICTURE_WORDS } from '$lib/callingVideoState';
	import type { PictureTrouble } from '$lib/pictureTrouble';
	import { shapesOf, type CallTile, type TileArrangement } from '$lib/callTiles';
	import {
		applyFill, applyPick, applySame, applySwap, applyWhole, arrangeCall, loadMemory, neighbourOf,
		rememberGone, saveMemory, scaleArrangement, waitsForDouble, DOUBLE_MS, MANY, STILL_MS,
		type TileMemory
	} from '$lib/callTileOrder';
	import type { PresenterOverlayElement, PresenterOverlayTool } from '$lib/calling/presenterOverlay';
	import PresenterOverlayCanvas from './PresenterOverlayCanvas.svelte';
	import ThingDots from '$lib/context-menu/ThingDots.svelte';
	import { callThing } from '$lib/context-menu/callThing';
	import { thing } from '$lib/context-menu/thing';
	import Icon from './ui/Icon.svelte';

	export interface ShownTile {
		id: string;
		kind: 'camera' | 'screen' | 'person';
		name: string;
		userId: string;
		stream: MediaStream | null;
		isLocal: boolean;
		mirror?: boolean;
		speaking?: boolean;
		muted?: boolean;
		listenOnly?: boolean;
		away?: boolean;
		trouble?: PictureTrouble | null;
		straight?: 'open' | 'down' | null;
		avatarUrl?: string | null;
		color?: string;
		initial: string;
	}

	let {
		callId,
		tiles,
		presenterOverlayVisible = false,
		activePresenterOverlayTileId = '',
		presenterOverlayTool = 'pen' as PresenterOverlayTool,
		presenterOverlayColor = '',
		presenterOverlayStrokeWidth = 2,
		presenterOverlayElementsByTile = {} as Record<string, PresenterOverlayElement[]>,
		onPresenterOverlayChange = (_tileId: string, _elements: PresenterOverlayElement[]) => {},
		onPresenterOverlayActivate = (_tileId: string) => {}
	}: {
		callId: string;
		tiles: ShownTile[];
		presenterOverlayVisible?: boolean;
		activePresenterOverlayTileId?: string;
		presenterOverlayTool?: PresenterOverlayTool;
		presenterOverlayColor?: string;
		presenterOverlayStrokeWidth?: number;
		presenterOverlayElementsByTile?: Record<string, PresenterOverlayElement[]>;
		onPresenterOverlayChange?: (tileId: string, elements: PresenterOverlayElement[]) => void;
		onPresenterOverlayActivate?: (tileId: string) => void;
	} = $props();

	let roomEl: HTMLDivElement | undefined = $state();
	let width = $state(0);
	let height = $state(0);
	let memory = $state<TileMemory>(loadMemory(callId));
	let loadedFor = $state(callId);
	let before = $state<TileArrangement | null>(null);
	let aspects = $state<Record<string, number>>({});
	let stills = $state<Record<string, boolean>>({});
	let resizing = $state(false);
	let moving = $state<string | null>(null);
	let over = $state<string | null>(null);
	let namesOpen = $state(false);
	let focusId = $state<string | null>(null);
	let videos = $state<Record<string, HTMLVideoElement | undefined>>({});

	let waitPick: { id: string; timer: ReturnType<typeof setTimeout> } | null = null;
	let stillTimer: ReturnType<typeof setTimeout> | null = null;
	let lastFrame = 0;
	let pull: { id: string; x: number; y: number; pulling: boolean; pointer: string } | null = null;

	$effect(() => {
		if (callId === loadedFor) return;
		loadedFor = callId;
		memory = loadMemory(callId);
		before = null;
	});

	const present = $derived(tiles.map((tile) => tile.id));
	$effect(() => {
		const next = rememberGone(memory, present, Date.now());
		if (JSON.stringify(next) !== JSON.stringify(memory)) memory = next;
	});
	$effect(() => {
		saveMemory(callId, memory);
	});

	const arithmetic = $derived(tiles.map((tile): CallTile => ({
		id: tile.id,
		kind: tile.kind,
		aspect: aspects[tile.id],
		whole: tile.kind === 'screen' || memory.whole.includes(tile.id)
	})));

	const gap = $derived(width > 0 && width < 600 ? 6 : 8);
	const room = $derived({ width: Math.max(1, width), height: Math.max(1, height), gap });

	let arrangement = $state<TileArrangement | null>(null);
	let hiddenIds = $state<string[]>([]);

	function place(scaleOnly = false) {
		if (width < 8 || height < 8) return;
		const fit = arrangeCall(arithmetic, memory, room, before);
		hiddenIds = fit.hidden;
		arrangement = scaleOnly && before ? scaleArrangement(before, room) : fit.arrangement;
		if (!scaleOnly) before = arrangement;
	}

	$effect(() => {
		void arithmetic; void memory; void width; void height;
		if (resizing && tiles.length > MANY && before) {
			arrangement = scaleArrangement(before, room);
			return;
		}
		place(false);
	});

	$effect(() => {
		if (!roomEl) return;
		const watch = new ResizeObserver(() => {
			if (!roomEl) return;
			const box = roomEl.getBoundingClientRect();
			const nextW = Math.round(box.width), nextH = Math.round(box.height);
			if (nextW === width && nextH === height) return;
			resizing = true;
			width = nextW;
			height = nextH;
			const now = performance.now();
			if (now - lastFrame >= 16) { lastFrame = now; place(tiles.length > MANY); }
			if (stillTimer) clearTimeout(stillTimer);
			stillTimer = setTimeout(() => { resizing = false; place(false); }, STILL_MS);
		});
		watch.observe(roomEl);
		const box = roomEl.getBoundingClientRect();
		width = Math.round(box.width);
		height = Math.round(box.height);
		return () => watch.disconnect();
	});

	const placed = $derived(new Map((arrangement?.tiles ?? []).map((tile) => [tile.id, tile])));
	const ranks = $derived(new Map((arrangement?.tiles ?? []).map((tile) => [tile.id, tile.rank])));

	function commit(next: TileMemory) {
		memory = next;
		place(false);
	}

	function pick(id: string) {
		commit(applyPick(memory, id));
	}
	function fill(id: string) {
		if (waitPick) { clearTimeout(waitPick.timer); waitPick = null; }
		commit(applyFill(memory, id));
	}
	function goBack() {
		if (memory.filled) commit({ ...memory, filled: null });
	}
	function same() {
		commit(applySame(memory));
	}
	function whole(id: string) {
		commit(applyWhole(memory, id));
	}
	function swap(a: string, b: string) {
		commit(applySwap(memory, a, b, present));
	}

	function onTileClick(id: string, event: MouseEvent) {
		if (moving) return;
		if (memory.filled) { goBack(); return; }
		if (event.detail > 1) { fill(id); return; }
		if (waitsForDouble(event instanceof PointerEvent ? undefined : 'mouse') && matchMedia('(pointer: fine)').matches) {
			if (waitPick) { clearTimeout(waitPick.timer); waitPick = null; fill(id); return; }
			waitPick = { id, timer: setTimeout(() => { waitPick = null; pick(id); }, DOUBLE_MS) };
			return;
		}
		pick(id);
	}

	function onPointerDown(id: string, event: PointerEvent) {
		if (event.button || memory.filled) return;
		pull = { id, x: event.clientX, y: event.clientY, pulling: false, pointer: event.pointerType };
		(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
	}
	function onPointerMove(event: PointerEvent) {
		if (!pull || memory.filled) return;
		if (!pull.pulling && Math.hypot(event.clientX - pull.x, event.clientY - pull.y) < 9) return;
		if (pull.pointer === 'touch') return;
		pull.pulling = true;
		moving = pull.id;
		const hit = document.elementsFromPoint(event.clientX, event.clientY)
			.map((node) => (node as Element).closest?.('[data-tile-id]'))
			.find((node) => node && (node as HTMLElement).dataset.tileId !== pull!.id) as HTMLElement | undefined;
		over = hit?.dataset.tileId ?? null;
	}
	function onPointerUp() {
		if (!pull) return;
		const { id, pulling } = pull;
		const target = over;
		pull = null;
		moving = null;
		over = null;
		if (pulling && target) swap(id, target);
	}

	function onKey(id: string, event: KeyboardEvent) {
		if (event.key === 'Escape') { event.preventDefault(); goBack(); return; }
		if (event.key === 'Enter' || event.key === ' ') {
			event.preventDefault();
			if (memory.filled) goBack();
			else if (event.shiftKey) fill(id);
			else pick(id);
			return;
		}
		const dir = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
		if (!dir || !arrangement || memory.filled) return;
		event.preventDefault();
		const next = neighbourOf(arrangement.tiles, id, dir[0], dir[1]);
		if (!next) return;
		if (event.shiftKey) swap(id, next);
		else {
			focusId = next;
			queueMicrotask(() => roomEl?.querySelector<HTMLElement>(`[data-tile-id="${CSS.escape(next)}"]`)?.focus());
		}
	}

	function watchVideo(id: string, node: HTMLVideoElement) {
		videos[id] = node;
		const read = () => {
			if (node.videoWidth > 0 && node.videoHeight > 0) aspects = { ...aspects, [id]: node.videoWidth / node.videoHeight };
		};
		read();
		node.addEventListener('loadedmetadata', read);
		node.addEventListener('resize', read);
		const tile = tiles.find((one) => one.id === id);
		const stop = tile?.kind === 'camera' && !tile.isLocal ? watchCameraFrames(node, (still) => { stills = { ...stills, [id]: still }; }) : () => {};
		return {
			destroy() {
				node.removeEventListener('loadedmetadata', read);
				node.removeEventListener('resize', read);
				stop();
				delete videos[id];
			}
		};
	}

	function labelOf(tile: ShownTile): string {
		const rank = ranks.get(tile.id) ?? 0;
		const kind = tile.kind === 'screen' ? $_('call_tile.screen') : tile.kind === 'camera' ? $_('call_tile.camera') : $_('call_tile.person');
		const order = rank === 1 ? `, ${$_('call_tile.biggest')}` : rank === 2 ? `, ${$_('call_tile.second')}` : rank === 3 ? `, ${$_('call_tile.third')}` : '';
		return `${tile.name}, ${kind}${order}`;
	}

	function menuOf(tile: ShownTile) {
		const rank = ranks.get(tile.id) ?? 0;
		return callThing({
			title: tile.name,
			userId: tile.isLocal ? 'local' : tile.userId,
			tile: {
				biggest: rank === 1 || memory.picked[0] === tile.id,
				filled: memory.filled === tile.id,
				camera: tile.kind === 'camera',
				whole: memory.whole.includes(tile.id),
				canSame: memory.picked.length > 0 || Boolean(memory.filled),
				pick: () => pick(tile.id),
				fill: () => fill(tile.id),
				wholePicture: () => whole(tile.id),
				same,
				move: () => { moving = tile.id; }
			}
		});
	}

	const hiddenNames = $derived(hiddenIds.map((id) => tiles.find((tile) => tile.id === id)?.name).filter(Boolean).join(', '));
</script>

<svelte:window
	onpointermove={onPointerMove}
	onpointerup={onPointerUp}
	onpointercancel={onPointerUp}
	onkeydown={(event) => { if (event.key === 'Escape' && memory.filled) { event.preventDefault(); goBack(); } }}
/>

<div class="call-tiles" class:resizing class:still={resizing} bind:this={roomEl} role="list" aria-label={$_('call_stage.people_label')}>
	{#each tiles as tile (tile.id)}
		{@const placeNow = memory.filled ? (memory.filled === tile.id ? { x: 0, y: 0, width, height, rank: 1 } : null) : placed.get(tile.id)}
		{@const shown = cameraShows(tile.trouble ?? null, Boolean(stills[tile.id]), tile.straight ?? null)}
		{@const blank = tile.kind === 'person' || !tile.stream || shown.blank}
		{@const shape = shapesOf({ kind: tile.kind, aspect: aspects[tile.id], whole: tile.kind === 'screen' || memory.whole.includes(tile.id) || memory.filled === tile.id })}
		{@const menu = menuOf(tile)}
		{@const rank = ranks.get(tile.id) ?? 0}
		<div
			class="media-tile call-tile"
			class:speaking={Boolean(tile.speaking) && !tile.muted}
			class:small={Boolean(placeNow && (placeNow.height < 84 || placeNow.width < 110))}
			class:pulled={moving === tile.id}
			class:over={over === tile.id}
			class:gone={!placeNow}
			role="listitem"
			tabindex={placeNow ? 0 : -1}
			data-tile-id={tile.id}
			data-kind={tile.kind}
			aria-label={labelOf(tile)}
			aria-pressed={memory.picked.includes(tile.id)}
			style={placeNow
				? `transform:translate(${placeNow.x}px,${placeNow.y}px);width:${placeNow.width}px;height:${placeNow.height}px;--narrowest:${shape.narrowest};--widest:${shape.widest};z-index:${rank ? 6 - rank : 1}`
				: 'transform:translate(-9999px,0);width:1px;height:1px'}
			use:thing={presenterOverlayVisible && tile.kind === 'screen' ? null : menu}
			onclick={(event) => {
				if (moving && moving !== tile.id) { swap(moving, tile.id); moving = null; return; }
				onTileClick(tile.id, event);
			}}
			ondblclick={(event) => { event.preventDefault(); fill(tile.id); }}
			onpointerdown={(event) => onPointerDown(tile.id, event)}
			onkeydown={(event) => onKey(tile.id, event)}
		>
			{#if tile.stream && tile.kind !== 'person'}
				<video
					class="tile-video"
					class:mirror={Boolean(tile.mirror)}
					class:contain={tile.kind === 'screen' || memory.whole.includes(tile.id) || memory.filled === tile.id}
					hidden={blank}
					autoplay
					playsinline
					muted
					use:bindMediaStream={tile.stream}
					use:watchVideo={tile.id}
				></video>
			{/if}
			{#if tile.kind === 'screen' && presenterOverlayVisible}
				<PresenterOverlayCanvas
					elements={presenterOverlayElementsByTile[tile.id] || []}
					enabled={presenterOverlayVisible}
					active={activePresenterOverlayTileId === tile.id}
					tool={presenterOverlayTool}
					strokeColor={presenterOverlayColor}
					strokeWidth={presenterOverlayStrokeWidth}
					tileLabel={tile.name}
					onChange={(elements) => onPresenterOverlayChange(tile.id, elements)}
					onActivate={() => onPresenterOverlayActivate(tile.id)}
				/>
			{/if}
			{#if blank}
				<span class="stamp" style={$inkFor(tile.color)}>
					{#if tile.avatarUrl}<img src={shownUrl(tile.avatarUrl)} alt="" />
					{:else}<span aria-hidden="true">{tile.initial}</span>{/if}
				</span>
			{/if}
			<span class="name">
				{#if tile.kind === 'screen'}<Icon name="monitor" size={12} />{/if}
				{#if tile.muted}<Icon name="micOff" size={12} label={$_('call_stage.muted')} />
				{:else if tile.listenOnly}<Icon name="headphones" size={12} label={$_('call_stage.listening')} />{/if}
				<span>{tile.name}</span>
				{#if shown.said}<span class="away">{$_(PICTURE_WORDS[shown.said])}</span>
				{:else if tile.away}<span class="away">{$_('call_tile.disconnected')}</span>{/if}
			</span>
			{#if rank && !memory.filled}<span class="rank" aria-hidden="true">{rank}</span>{/if}
			<span class="corner">
				<ThingDots thing={menu} class="w-ibtn w-ibtn--sm" />
			</span>
		</div>
	{/each}
	{#if arrangement?.more && !memory.filled}
		<button
			type="button"
			class="call-tile-more"
			style={`transform:translate(${arrangement.more.rect.x}px,${arrangement.more.rect.y}px);width:${arrangement.more.rect.width}px;height:${arrangement.more.rect.height}px`}
			aria-label={$_('call_tile.more', { values: { n: hiddenIds.length } })}
			onclick={() => (namesOpen = !namesOpen)}
		>+{hiddenIds.length}</button>
		{#if namesOpen}<p class="call-tile-more-names">{hiddenNames}</p>{/if}
	{/if}
</div>

<style>
	.call-tiles {
		position: relative;
		width: 100%;
		height: 100%;
		min-height: 0;
		overflow: hidden;
		touch-action: none;
	}
	.call-tile {
		position: absolute;
		left: 0;
		top: 0;
		isolation: isolate;
		display: grid;
		place-items: center;
		overflow: hidden;
		box-sizing: border-box;
		border: var(--w-bw) solid var(--w-line);
		border-radius: var(--radius-lg);
		background: var(--w-sink);
		container-type: size;
		user-select: none;
		cursor: pointer;
		transition:
			transform 0.26s var(--w-ease),
			width 0.26s var(--w-ease),
			height 0.26s var(--w-ease),
			border-color var(--w-dur-1) var(--w-ease),
			box-shadow var(--w-dur-1) var(--w-ease);
	}
	.call-tiles.still .call-tile,
	.call-tile.pulled {
		transition: none;
	}
	.call-tile.gone {
		visibility: hidden;
		pointer-events: none;
	}
	.call-tile.speaking {
		border-color: var(--w-online);
		box-shadow: inset 0 0 0 1px var(--w-online);
	}
	.call-tile.over {
		border-color: var(--w-accent);
		box-shadow: inset 0 0 0 1px var(--w-accent);
	}
	.call-tile.pulled {
		z-index: 20;
		opacity: 0.82;
		cursor: grabbing;
	}
	.tile-video {
		position: absolute;
		inset: 0;
		margin: auto;
		width: 100%;
		height: 100%;
		max-width: calc(100cqh * var(--widest, 1.78));
		max-height: calc(100cqw / var(--narrowest, 0.89));
		object-fit: cover;
		object-position: 50% 30%;
	}
	.tile-video.contain {
		max-width: none;
		max-height: none;
		object-fit: contain;
	}
	.tile-video[hidden] {
		display: block;
		opacity: 0;
	}
	.mirror {
		transform: scaleX(-1);
	}
	.stamp {
		display: grid;
		place-items: center;
		overflow: hidden;
		width: clamp(40px, 26%, 88px);
		aspect-ratio: 1;
		border-radius: var(--w-avr);
		background: var(--disc, var(--w-raise));
		color: var(--on, var(--w-text));
		font: 600 calc(22px * var(--w-fs)) / 1 var(--w-serif);
	}
	.stamp img {
		width: 100%;
		height: 100%;
		object-fit: cover;
	}
	.name {
		position: absolute;
		z-index: 3;
		bottom: 8px;
		left: 8px;
		display: inline-flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 0 6px;
		overflow: hidden;
		box-sizing: border-box;
		max-width: calc(100% - 16px);
		padding: 2px 8px;
		border-radius: var(--radius-inner);
		background: color-mix(in srgb, var(--w-bg) 78%, transparent);
		color: var(--w-text);
		font: var(--w-t-caption);
		white-space: nowrap;
		pointer-events: none;
	}
	.name > span {
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.name > .away {
		color: var(--w-mute);
		white-space: normal;
	}
	.rank {
		position: absolute;
		top: 8px;
		right: 40px;
		z-index: 3;
		display: grid;
		place-items: center;
		width: 22px;
		height: 22px;
		border-radius: 50%;
		background: var(--w-accent);
		color: var(--w-on-accent);
		font: 500 calc(12px * var(--w-fs)) / 1 var(--w-sans);
	}
	.corner {
		position: absolute;
		z-index: 3;
		top: 8px;
		right: 8px;
		display: flex;
		gap: 4px;
	}
	.corner > :global(button) {
		background: color-mix(in srgb, var(--w-bg) 78%, transparent);
	}
	.call-tile-more {
		position: absolute;
		left: 0;
		top: 0;
		display: grid;
		place-items: center;
		border: 1px dashed var(--w-line-strong);
		border-radius: var(--radius-lg);
		background: transparent;
		color: var(--w-mute);
		font: 500 calc(16px * var(--w-fs)) / 1 var(--w-sans);
		cursor: pointer;
	}
	.call-tile-more-names {
		position: absolute;
		left: 8px;
		right: 8px;
		bottom: 8px;
		z-index: 8;
		margin: 0;
		padding: 8px 10px;
		border-radius: var(--radius-md);
		background: var(--w-bg2);
		color: var(--w-text);
		font: var(--w-t-small);
	}
	@media (hover: hover) {
		.call-tile:not(:hover, :focus-within) .corner > :global(.thing-dots:not(.thing-dots--open)) {
			opacity: 0;
		}
	}
	@media (hover: none) and (pointer: coarse) {
		.corner :global(.thing-dots) {
			display: none;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.call-tile {
			transition: none;
		}
	}
	:global(:root[data-motion='reduce']) .call-tile {
		transition: none;
	}
	.call-tile:focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: 2px;
	}
	.small .name {
		left: 4px;
		bottom: 4px;
		padding: 1px 6px;
		max-width: calc(100% - 8px);
	}
</style>
