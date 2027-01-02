<script lang="ts" module>
	import type { PictureTrouble } from '$lib/pictureTrouble';

	export interface ShownTile {
		/** `callTileId`: the same while somebody's camera goes off and on. */
		id: string;
		kind: 'camera' | 'screen' | 'person';
		name: string;
		/** `user-2` as in the lists of a call, or `local` for this person. */
		userId: string;
		stream: MediaStream | null;
		isLocal: boolean;
		mirror?: boolean;
		speaking?: boolean;
		muted?: boolean;
		listenOnly?: boolean;
		/** In the call, but nothing comes from them. */
		away?: boolean;
		trouble?: PictureTrouble | null;
		straight?: 'open' | 'down' | null;
		avatarUrl?: string | null;
		color?: string;
		initial: string;
	}
</script>

<script lang="ts">
	/**
	 * The pictures of a call, all of them in sight. They fill the room there is, a click makes one bigger right where it
	 * is, and the others make room. One flat list: every tile is placed by position and size and never leaves its place in
	 * the page, because a `<video>` that does goes black for a moment. Where everybody is comes from callTiles.ts.
	 */
	import { onDestroy, untrack } from 'svelte';
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { _ } from '$lib/i18n';
	import { bindMediaStream } from '$lib/mediaStreamBinding';
	import { watchCameraFrames } from '$lib/cameraFrames';
	import { livekitShareOf } from '$lib/livekitShare';
	import { inkFor } from '$lib/theme/identity';
	import { cameraShows, PICTURE_WORDS } from '$lib/callingVideoState';
	import { shapesOf, type CallTile } from '$lib/callTiles';
	import {
		applyPick, applySame, applyTrade, applyWhole, aspectOf, canTrade, neighbourOf, remember, scaleArrangement, seated, tilePlace,
		DOUBLE_MS, MANY, STILL_MS, type TileMemory
	} from '$lib/callTileOrder';
	import { callTilePicks } from '$lib/callTilePicks';
	import type { PresenterOverlayElement, PresenterOverlayTool } from '$lib/calling/presenterOverlay';
	import LivekitShareGate from './LivekitShareGate.svelte';
	import PresenterOverlayCanvas from './PresenterOverlayCanvas.svelte';
	import ThingDots from '$lib/context-menu/ThingDots.svelte';
	import { callThing } from '$lib/context-menu/callThing';
	import { thing } from '$lib/context-menu/thing';
	import Icon from './ui/Icon.svelte';
	import Menu from './ui/Menu.svelte';

	interface Props {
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
	}
	let {
		callId, tiles, presenterOverlayVisible = false, activePresenterOverlayTileId = '', presenterOverlayTool = 'pen', presenterOverlayColor = '',
		presenterOverlayStrokeWidth = 2, presenterOverlayElementsByTile = {}, onPresenterOverlayChange = () => {}, onPresenterOverlayActivate = () => {}
	}: Props = $props();

	// ---------- who is big ----------
	const memory = $derived(callTilePicks.of(callId, $callTilePicks));
	const change = (how: (memory: TileMemory) => TileMemory) => callTilePicks.change(callId, how);
	// `tiles` is rebuilt whenever somebody speaks. What depends on who is here looks at these words instead.
	const here = $derived(JSON.stringify(tiles.map(({ id, kind }) => [id, kind])));
	$effect.pre(() => {
		void here; void callId;
		untrack(() => { if (tiles.length) change((now) => remember(now, tiles, Date.now())); });
	});
	const alone = $derived(tiles.length < 2);
	const filled = $derived(tiles.some(({ id }) => id === memory.filled) ? memory.filled : null);

	const pick = (id: string) => change((now) => applyPick(now, id));
	const same = () => change(applySame);
	const fill = (id: string, picked = memory.picked) => change((now) => ({ ...now, picked, filled: id }));
	const leave = () => change((now) => ({ ...now, filled: null }));

	// ---------- the room ----------
	let roomEl = $state<HTMLDivElement>();
	let size = $state.raw({ width: 0, height: 0 });
	/** The room of the last calculation. With many people it waits until the window stands still, and what there is grows along. */
	let madeFor = $state.raw({ width: 0, height: 0 });
	/** Nothing slides while the window gets another size, nor when the call opens. */
	let settling = $state(true);
	$effect(() => {
		if (!roomEl) return;
		let still: ReturnType<typeof setTimeout>;
		// It says so at most once per picture of the screen, and before that one is painted.
		const watch = new ResizeObserver(([{ contentRect }]) => {
			const next = { width: Math.round(contentRect.width), height: Math.round(contentRect.height) };
			if (next.width === size.width && next.height === size.height) return;
			size = next;
			if (tiles.length <= MANY || !madeFor.width) madeFor = next;
			settling = true;
			clearTimeout(still);
			still = setTimeout(() => { madeFor = size; settling = false; }, STILL_MS);
		});
		watch.observe(roomEl);
		return () => { watch.disconnect(); clearTimeout(still); };
	});

	// ---------- where everybody is ----------
	/** The real shape of a picture is known only when it plays, and a phone that is turned changes it. */
	let aspects = $state.raw<Record<string, number>>({});
	const callTileOf = ({ id, kind }: ShownTile): CallTile => ({ id, kind, aspect: aspects[id] });
	/** All that it depends on. Who speaks or is muted is not in here, and the same people once more would already move. */
	const asked = $derived(JSON.stringify([seated(tiles.map(callTileOf), memory.order), memory.picked, memory.whole, madeFor]));
	/** Plain on purpose: nothing waits for what it knows. */
	const place = tilePlace();
	// Derived and no effect: however often it runs, it cannot set itself off.
	const made = $derived.by(() => {
		void asked;
		return untrack(() => madeFor.width < 8 || madeFor.height < 8 ? null : place.arrange(tiles.map(callTileOf), memory, { ...madeFor, gap: madeFor.width < 600 ? 6 : 8 }));
	});
	const shown = $derived(made && (size === madeFor ? made : scaleArrangement(made, size)));
	const places = $derived(new Map(shown?.tiles.map((tile) => [tile.id, tile])));
	const hidden = $derived(shown?.more ? tiles.filter(({ id }) => shown.more!.ids.includes(id)) : []);

	const byId = $derived(new Map(tiles.map((tile) => [tile.id, tile])));
	/** In the page they stand in the order they came, whatever order they are handed over in. */
	let came: string[] = [];
	const steady = $derived.by(() => {
		const known = new Set(came);
		came = [...came.filter((id) => byId.has(id)), ...[...byId.keys()].filter((id) => !known.has(id))];
		// Whoever stands behind "+n" without a picture needs no tile, unless they fill the room. A picture keeps its own, so that it plays on.
		return came.map((id) => byId.get(id)!).filter(({ id, kind }) => kind !== 'person' || !shown || places.has(id) || id === filled);
	});

	// ---------- clicks ----------
	/** `mouse`, `pen` or `touch`, of the last press. Not every browser says it with the click. */
	let pointer = '';
	let last: { id: string; at: number; x: number; y: number; picked: string[]; left: boolean; timer?: ReturnType<typeof setTimeout> } | null = null;
	onDestroy(() => clearTimeout(last?.timer));

	function press(id: string, event: MouseEvent) {
		if (pulled && event.detail) return; // the end of a pull is no click
		if (moving) { const one = moving; moving = null; trade(one, id); return; }
		if (alone && !filled) return; // it has the whole room already
		// Keys and screen readers have no second click to wait for, and a finger has the menu.
		if (!event.detail || pointer === 'touch') { if (filled) leave(); else pick(id); return; }
		const { timeStamp: at, clientX: x, clientY: y } = event;
		if (last && at - last.at < 500 && Math.hypot(x - last.x, y - last.y) < 14) {
			// The second one means the same picture, although somebody else may be under the pointer by now. What the first one did goes back.
			clearTimeout(last.timer);
			if (!last.left) fill(last.id, last.picked);
			last = null;
			return;
		}
		const one: NonNullable<typeof last> = (last = { id, at, x, y, picked: memory.picked, left: Boolean(filled) });
		if (filled) leave();
		else one.timer = setTimeout(() => { one.picked = memory.picked; pick(id); }, DOUBLE_MS);
	}

	// ---------- trading places ----------
	/** "Move" in the menu: the next picture that is pressed is the other one. */
	let moving = $state<string | null>(null);
	let pull: { id: string; x: number; y: number; on: HTMLElement } | null = null;
	/** The picture that hangs on the pointer, how far it is from its place, and the one under it. */
	let carried = $state.raw<{ id: string; x: number; y: number; over: string | null } | null>(null);
	let pulled = false;

	function tradable(a: string, b: string) {
		const one = places.has(a) && byId.get(a), two = places.has(b) && byId.get(b);
		return one && two && canTrade(one, two, memory.picked) ? ([one, two] as const) : null;
	}
	function trade(a: string, b: string) {
		const both = tradable(a, b);
		if (!both) return;
		const [one, two] = both.map((tile) => ({ ...callTileOf(tile), whole: memory.whole.includes(tile.id) }));
		place.trade(one, two);
		change((now) => applyTrade(now, ...both));
	}
	function takeHold(id: string, event: PointerEvent) {
		pointer = event.pointerType;
		pulled = false;
		if (!event.button && pointer !== 'touch' && !filled && !alone) pull = { id, x: event.clientX, y: event.clientY, on: event.currentTarget as HTMLElement };
	}
	function onMove(event: PointerEvent) {
		if (!pull) return;
		if (!(event.buttons & 1)) { letGo(); return; } // let go outside the window
		const { id, on } = pull, x = event.clientX - pull.x, y = event.clientY - pull.y;
		if (!carried) {
			if (Math.hypot(x, y) < 9) return;
			on.setPointerCapture?.(event.pointerId); // also when it leaves the window
		}
		const under = document.elementsFromPoint(event.clientX, event.clientY).map((node) => node.closest<HTMLElement>('.call-tile')?.dataset.tileId).find((one) => one && one !== id);
		carried = { id, x, y, over: under && roomEl?.contains(on) && tradable(id, under) ? under : null };
	}
	function letGo(event?: PointerEvent) {
		const held = carried;
		pull = null;
		carried = null;
		if (held) pulled = true;
		if (!event) return; // given up, and the button may still be down
		if (held?.over) trade(held.id, held.over);
		setTimeout(() => (pulled = false)); // the click that belongs to this comes before
	}

	// ---------- keys ----------
	const WAYS: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
	/** Enter and Space are a click of the button. */
	function onKey(id: string, event: KeyboardEvent) {
		if (event.key === 'Enter' && (event.shiftKey || event.repeat)) {
			event.preventDefault();
			if (event.repeat) return;
			if (filled) leave(); else if (!alone) fill(id);
			return;
		}
		const way = WAYS[event.key];
		if (!way || filled || !shown || event.ctrlKey || event.altKey || event.metaKey) return;
		event.preventDefault();
		const next = neighbourOf(shown.tiles, id, ...way);
		if (!next) return;
		if (event.shiftKey) trade(id, next);
		else roomEl?.querySelector<HTMLElement>(`[data-tile-id="${CSS.escape(next)}"] > .press`)?.focus({ preventScroll: true });
	}
	function onEscape(event: KeyboardEvent) {
		if (event.key !== 'Escape' || event.defaultPrevented || !(filled || moving || carried)) return;
		// Somebody who writes beside the call means what they write in.
		const at = document.activeElement;
		if (at && at !== document.body && !roomEl?.closest('.call-room')?.contains(at)) return;
		event.preventDefault();
		if (carried) letGo();
		else if (moving) moving = null;
		else leave();
	}

	// ---------- a picture ----------
	/** Cameras from which no new picture has come for a while. */
	let stills = $state.raw<Record<string, boolean>>({});
	/** Who has a `<video>`. It stays in the tile, hidden, while their camera is off. */
	const filmed = new Set<string>();
	type Watched = Pick<ShownTile, 'id' | 'kind' | 'isLocal'>;
	function watchVideo(node: HTMLVideoElement, tile: Watched) {
		const { id } = tile;
		let stop: (() => void) | undefined;
		const still = (now: boolean) => { if (Boolean(stills[id]) !== now) stills = { ...stills, [id]: now }; };
		const watch = ({ kind, isLocal }: Watched) => { stop = kind === 'camera' && !isLocal ? watchCameraFrames(node, still) : undefined; };
		const read = () => {
			const aspect = aspectOf(node.videoWidth, node.videoHeight, aspects[id]);
			if (aspect !== (aspects[id] ?? 16 / 9)) aspects = { ...aspects, [id]: aspect };
			if (node.videoWidth) still(false); // both events come with a new picture
		};
		read();
		node.addEventListener('loadedmetadata', read);
		node.addEventListener('resize', read);
		filmed.add(id);
		watch(tile);
		return {
			// This comes whenever somebody speaks, and then nothing is different.
			update(next: Watched) {
				if (next.kind === tile.kind && next.isLocal === tile.isLocal) return;
				tile = next;
				stop?.();
				watch(next);
				still(next.kind === 'camera'); // the camera is on again: their face stays until the first picture is there
				if (next.kind === 'camera') node.requestVideoFrameCallback?.(() => still(false)); // whatever else the browser says or doesn't
			},
			destroy() {
				node.removeEventListener('loadedmetadata', read);
				node.removeEventListener('resize', read);
				stop?.();
				filmed.delete(id);
				still(false);
			}
		};
	}

	/** 1 for the biggest, then 2 and 3, of those this person picked. A screen that is big by itself was not picked. */
	const rankOf = (id: string): number => (memory.picked.includes(id) ? (places.get(id)?.rank ?? 0) : 0);
	function wordsFor(tile: ShownTile, said: PictureTrouble | null): string {
		const kind = tile.kind === 'screen' ? '' : $_(tile.kind === 'camera' ? 'call_tile.camera' : 'call_tile.no_camera');
		const sound = tile.muted ? $_('call_stage.muted') : tile.listenOnly ? $_('call_stage.listening') : '';
		const trouble = said ? $_(PICTURE_WORDS[said]) : tile.away ? $_('call_tile.disconnected') : '';
		const rank = rankOf(tile.id);
		return [tile.name, kind, sound, trouble, rank ? $_(['call_tile.biggest', 'call_tile.second', 'call_tile.third'][Math.min(rank, 3) - 1]) : ''].filter(Boolean).join(', ');
	}

	function menuOf(tile: ShownTile) {
		const { id } = tile;
		// A shared screen is on top by itself: picking it changes nothing anybody sees.
		const already = !memory.picked.length && places.get(id)?.rank === 1 && shown!.tiles.filter(({ rank }) => rank === 1).length === 1;
		return callThing({
			title: tile.name,
			userId: tile.userId,
			tile: {
				pick: alone || already ? undefined : () => pick(id),
				biggest: memory.picked[0] === id,
				fill: alone && !filled ? undefined : () => (filled ? leave() : fill(id)),
				filled: Boolean(filled),
				whole: tile.kind === 'camera' ? () => change((now) => applyWhole(now, id)) : undefined,
				isWhole: memory.whole.includes(id),
				same: memory.picked.length ? same : undefined,
				move: filled || !shown?.tiles.some((one) => tradable(id, one.id)) ? undefined : () => (moving = id)
			}
		});
	}
</script>

<svelte:window onpointermove={onMove} onpointerup={letGo} onpointercancel={() => letGo()} onkeydown={onEscape} />

<div class="call-tiles" class:settling class:moving bind:this={roomEl} role="group" aria-label={$_('call_stage.people_label')}>
	{#each steady as tile (tile.id)}
		{@const fills = filled === tile.id}
		{@const at = fills ? { x: 0, y: 0, ...size, rank: 0 } : places.get(tile.id)}
		{@const box = at ?? shown?.more?.rect}
		{@const held = carried?.id === tile.id ? carried : null}
		{@const whole = tile.kind === 'screen' || fills || memory.whole.includes(tile.id)}
		{@const shape = shapesOf({ ...callTileOf(tile), whole })}
		{@const { said, blank } = cameraShows(tile.trouble ?? null, Boolean(stills[tile.id]), tile.straight ?? null)}
		{@const share = tile.kind === 'screen' ? livekitShareOf(tile.stream) : null}
		{@const waits = share !== null && share.state !== 'open'}
		{@const picture = tile.kind !== 'person' && !waits ? tile.stream : null}
		{@const draws = presenterOverlayVisible && tile.kind === 'screen'}
		{@const menu = menuOf(tile)}
		<div
			class="media-tile call-tile"
			class:speaking={tile.speaking}
			class:drawing={draws && activePresenterOverlayTileId === tile.id}
			class:small={at && (at.height < 84 || at.width < 110)}
			class:fills
			class:hidden={!at}
			class:carried={held || moving === tile.id}
			class:over={carried?.over === tile.id}
			data-tile-id={tile.id}
			data-kind={tile.kind}
			inert={!at || (filled !== null && !fills)}
			style:transform={box && `translate(${box.x + (held?.x ?? 0)}px, ${box.y + (held?.y ?? 0)}px)`}
			style:width={box && `${box.width}px`}
			style:height={box && `${box.height}px`}
			style:--narrowest={shape.narrowest}
			style:--widest={shape.widest}
			use:thing={draws ? null : menu}
		>
			{#if picture || filmed.has(tile.id)}
				<video
					class="tile-video"
					class:mirror={tile.mirror}
					class:contain={whole}
					hidden={!picture || blank}
					autoplay
					playsinline
					muted
					use:bindMediaStream={picture}
					use:watchVideo={{ id: tile.id, kind: tile.kind, isLocal: tile.isLocal }}
				></video>
			{/if}
			{#if !waits && (!picture || blank)}
				<span class="stamp" style={$inkFor(tile.color)}>
					{#if tile.avatarUrl}<img src={shownUrl(tile.avatarUrl)} alt="" />
					{:else}<span aria-hidden="true">{tile.initial}</span>{/if}
				</span>
			{/if}
			<button
				type="button"
				class="press"
				aria-label={wordsFor(tile, said)}
				aria-pressed={memory.picked.includes(tile.id)}
				onpointerdown={(event) => takeHold(tile.id, event)}
				onclick={(event) => press(tile.id, event)}
				onkeydown={(event) => onKey(tile.id, event)}
			></button>
			{#if draws}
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
			<span class="name" aria-hidden="true">
				{#if tile.kind === 'screen'}<Icon name="monitor" size={12} />{/if}
				{#if tile.muted}<Icon name="micOff" size={12} label={$_('call_stage.muted')} />
				{:else if tile.listenOnly}<Icon name="headphones" size={12} label={$_('call_stage.listening')} />{/if}
				<span>{tile.name}</span>
				{#if said}<span class="away">{$_(PICTURE_WORDS[said])}</span>
				{:else if tile.away}<span class="away">{$_('call_tile.disconnected')}</span>{/if}
			</span>
			{#if !alone && !fills && rankOf(tile.id)}<span class="rank" aria-hidden="true">{rankOf(tile.id)}</span>{/if}
			{#if share}<LivekitShareGate {share} />{/if}
			<span class="corner"><ThingDots thing={menu} always class="w-ibtn w-ibtn--sm" /></span>
		</div>
	{/each}
	{#if shown?.more && !filled}
		{@const { x, y, width, height } = shown.more.rect}
		<div class="more" class:speaking={hidden.some(({ speaking }) => speaking)} style:transform={`translate(${x}px, ${y}px)`} style:width={`${width}px`} style:height={`${height}px`}>
			<Menu
				class="more-key"
				label={$_('call_stage.people_label')}
				triggerLabel={$_('call_stage.more', { values: { n: hidden.length } })}
				items={hidden.map(({ id, name }) => ({ id, label: name, keepCase: true, onSelect: () => pick(id) }))}
			>+{hidden.length}</Menu>
		</div>
	{/if}
	{#if moving}<p class="hint" role="status">{$_('call_tile.move_where')}</p>{/if}
</div>

<style>
	.call-tiles {
		position: relative;
		width: 100%;
		height: 100%;
		overflow: hidden;
	}
	.call-tile,
	.more {
		position: absolute;
		top: 0;
		left: 0;
		width: 0;
		height: 0;
		box-sizing: border-box;
		transition:
			transform 0.26s var(--w-ease),
			width 0.26s var(--w-ease),
			height 0.26s var(--w-ease);
	}
	.call-tile {
		z-index: 1;
		isolation: isolate; /* its name and its dots stay under the call bar and what that says */
		display: grid;
		place-items: center;
		overflow: hidden;
		border-radius: var(--radius-lg);
		background: var(--w-sink);
		container-type: size;
		user-select: none;
	}
	.settling .call-tile,
	.settling .more,
	.call-tile.carried {
		transition: none;
	}
	/* The edge lies over the picture. */
	.call-tile::after {
		content: '';
		position: absolute;
		z-index: 5;
		inset: 0;
		border: var(--w-bw) solid var(--w-line);
		border-radius: inherit;
		pointer-events: none;
		transition: border-color var(--w-dur-1) var(--w-ease);
	}
	.call-tile.speaking::after {
		border: 2px solid var(--w-online);
	}
	.call-tile:is(.drawing, .over)::after {
		border: 2px solid var(--w-accent);
	}
	/* Clear, and not away: Firefox stops a picture nobody can see, and then nobody learns when the camera is back. */
	.call-tile.hidden {
		z-index: 0;
		opacity: 0;
	}
	.call-tile.fills {
		z-index: 3;
	}
	.call-tile.carried {
		z-index: 4;
		opacity: 0.82;
	}

	/* Around a picture that would be cropped too much some of the tile stays empty. */
	.tile-video {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		max-width: calc(100cqh * var(--widest));
		max-height: calc(100cqw / var(--narrowest));
		margin: auto;
		object-fit: cover;
		object-position: 50% 30%;
	}
	.tile-video.contain {
		object-fit: contain;
		object-position: center;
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
		width: clamp(28px, min(26cqw, 46cqh), 88px);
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

	.press {
		position: absolute;
		z-index: 1;
		inset: 0;
		padding: 0;
		border: 0;
		border-radius: inherit;
		background: none;
		cursor: pointer;
		touch-action: manipulation;
	}
	.press:focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: -4px;
	}
	.call-tile.carried .press {
		cursor: grabbing;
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
	/* On a small tile the words stand under the name. */
	.name > .away {
		color: var(--w-mute);
		white-space: normal;
	}
	.small .name {
		bottom: 4px;
		left: 4px;
		max-width: calc(100% - 8px);
		padding: 1px 6px;
	}
	.small .stamp {
		margin-bottom: 18px;
	}
	/* Words under the name leave no room for a face. */
	.small:has(.away) .stamp {
		visibility: hidden;
	}
	.rank {
		position: absolute;
		z-index: 3;
		top: 8px;
		left: 8px;
		display: grid;
		place-items: center;
		width: 22px;
		height: 22px;
		border-radius: 50%;
		background: color-mix(in srgb, var(--w-bg) 78%, transparent);
		color: var(--w-text);
		font: 500 calc(12px * var(--w-fs)) / 1 var(--w-sans);
		pointer-events: none;
	}
	.corner {
		position: absolute;
		z-index: 4;
		top: 8px;
		right: 8px;
		display: flex;
	}
	.small .corner {
		top: 2px;
		right: 2px;
	}
	.corner > :global(button) {
		background: color-mix(in srgb, var(--w-bg) 78%, transparent);
	}
	@media (hover: hover) {
		.call-tile:not(:hover, :focus-within) .corner > :global(.thing-dots:not(.thing-dots--open)) {
			opacity: 0;
		}
	}
	/* A finger has the long press. */
	@media (hover: none) {
		.corner {
			display: none;
		}
	}

	.more {
		z-index: 1;
	}
	.more > :global(.more-key) {
		width: 100%;
		height: 100%;
		border: var(--w-bw) dashed var(--w-line-strong);
		border-radius: var(--radius-lg);
		background: transparent;
		color: var(--w-mute);
		font: 500 calc(18px * var(--w-fs)) / 1 var(--w-mono);
		cursor: pointer;
	}
	.more.speaking > :global(.more-key) {
		border: 2px solid var(--w-online);
	}
	.hint {
		position: absolute;
		z-index: 6;
		top: 8px;
		left: 50%;
		max-width: calc(100% - 16px);
		margin: 0;
		padding: 6px 12px;
		border-radius: var(--radius-md);
		background: var(--w-bg2);
		box-shadow: var(--w-shadow);
		color: var(--w-text);
		font: var(--w-t-small);
		transform: translateX(-50%);
		pointer-events: none;
	}
</style>
