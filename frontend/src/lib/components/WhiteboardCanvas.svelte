<script lang="ts">
	import { onScreen } from '$lib/onScreen';
	import { _ } from '$lib/i18n';
	import { onMount, onDestroy } from 'svelte';
	import { get } from 'svelte/store';
	import { boardStore, elements, layers, viewport, activeTool, selection, canUndo, canRedo, policy } from '$lib/whiteboard/boardStore';
	import { mayErase } from '$lib/whiteboard/boardElements';
	import { boardOpened, forThisBoard, notForBoard, pressedAt } from '$lib/whiteboard/boardKeys';
	import { copiedElsewhere, copyByButton, forBoard, pasteByButton, putInClipboard, takeFromClipboard, type Carried } from '$lib/whiteboard/boardClipboard';
	import type { WhiteboardLayer } from '$lib/whiteboard/boardTypes';
	import { renderPaperPattern } from '$lib/whiteboard/paperPattern';
	import type { ToolType } from '$lib/whiteboard/boardStore';
	import { renderElements, renderLayersWithBlend, renderSelectionBox, renderHandles, renderDrawPreview, renderSelectionRect, renderGuides, renderRemoteCursors, preloadImage } from '$lib/whiteboard/boardRenderer';
	import { type BBox, angleOf, boardToScreen, frameOf, clampZoom, getSelectionBBox, getSelectionHandles, handleCursor, hitTestElement, hitTestHandle, middleOf, movableOf, pickElement, screenToBoard, turned } from '$lib/whiteboard/coords';
	import { roundFine } from '$lib/whiteboard/penLine';
	import type { BoardElement, CodeElement } from '$lib/whiteboard/elementTypes';
	import { generateElementId } from '$lib/whiteboard/elementTypes';
	import { drawFlowDots, drawFlowHandle, drawFlowHints, drawFlowLinkSelected, drawFlowWords, flowLook, flowThings, setFlowMostWords, type FlowHint } from '$lib/whiteboard/flowDraw';
	import { flowSpots, isFlowLink, isFlowNode, leadsNowhere, placeFlowLinks, readFlowMap } from '$lib/whiteboard/flowMap';
	import { pilingUp } from '$lib/whiteboard/flowSim';
	import { FLOW_TRAVEL_MS, type FlowView } from '$lib/whiteboard/flowPlayer';
	import { flowHandleParts, flowNameWanted, setFlowNames } from '$lib/whiteboard/flowTool';
	import { getToolHandler, nudgeSelection, onTextPlacement, type ToolPointerEvent, type ToolInteraction, type TextPlacement } from '$lib/whiteboard/tools';
	import { boardSyncReady, broadcastCursor } from '$lib/whiteboard/boardSync';
	import { getRasterStrokeDirtyBounds } from '$lib/whiteboard/rasterLayers';
	import { dequeueWhiteboardImport, queueWhiteboardImport, whiteboardPendingImports, type PendingWhiteboardImport } from '$lib/whiteboard/whiteboardSurface';
	import { createWhiteboardImageElement, mayWorkLater, orderForNew, stepAside, uploadWhiteboardImage } from '$lib/whiteboard/imageImports';
	import { getChannelBoardId } from '$lib/whiteboard/boardTypes';
	import { layerAllowsNewContent } from '$lib/whiteboard/layerEditingLocks';
	import { resolveFlowLayerId, resolveWhiteboardLayerId, resolveWritableWhiteboardLayerId, MAX_WHITEBOARD_LAYERS } from '$lib/whiteboard/layers';
	import { planPaste, stripDangerousClipboardText, suggestPasteLayerName } from '$lib/whiteboard/codePaste';
	import { buildCodeElement, buildTextElement } from '$lib/whiteboard/textMetrics';
	import { loadFontsForBoard, onFontsLoaded, setActiveFontScope } from '$lib/whiteboard/fontAssets';
	import { accessibilityReducedMotion } from '$lib/accessibility';
	import { profileOsReducedMotion } from '$lib/profileAppearance';
	import { createHands, FINGER_STARTS, firstToMove, HALF_MS, isEraserEnd } from '$lib/whiteboard/boardHands';
	import { zoomGestures } from '$lib/zoom/gestures';
	import type { Step } from '$lib/zoom/view';
	import Icon from './ui/Icon.svelte';
	import WhiteboardSelectionBar from './WhiteboardSelectionBar.svelte';
	import './WhiteboardCanvas.css';

	export let remoteCursors: Array<{ userId: string; username: string; color: string; x: number; y: number }> = [];
	export let boardId = '';
	export let channelId = '';
	export let username = '';
	export let userColor = '#6366f1';
	export let syncReady = false;
	export let showGrid = true;
	export let paperPattern: 'grid' | 'dots' | 'lines' | 'none' = 'grid';
	export let paperSpacing = 24;
	export let paperGuideColor = '';
	export let paperGuideOpacity = 1;
	export let paperColor = '';

	export let readOnly = false;
	/** The flow map that is being played on this board. */
	export let flow: FlowView = { shown: null, playing: false, by: '', flight: null };

	const drawingTools: ReadonlySet<string> = new Set(['pen', 'line', 'rect', 'ellipse', 'arrow', 'text', 'flow']);
	/** These open something where one taps, so a finger is only heard when it leaves again. */
	const tapTools: ReadonlySet<string> = new Set(['text', 'math']);
	const cursorDisplay = new Map<string, { userId: string; username: string; color: string; x: number; y: number; tx: number; ty: number }>();
	let cursorAnimId = 0;

	let containerEl: HTMLDivElement;
	let baseCanvas: HTMLCanvasElement;
	let interactionCanvas: HTMLCanvasElement;
	let textOverlay: HTMLTextAreaElement | null = null;
	let canvasWidth = 0;
	let canvasHeight = 0;
	let dpr = 1;
	let animFrameId = 0;
	let currentInteraction: ToolInteraction | null = null;
	/** Whose interaction it is, with which tool, since when, where it began and where it is, and what could be undone and was selected before it. */
	let hand = { pointer: -1, tool: '', since: 0, from: null as ToolPointerEvent | null, at: null as ToolPointerEvent | null, undo: [] as Parameters<typeof boardStore.undoSince>[0], selection: new Set<string>() };
	/** A finger that is down and has not done anything yet: a second one can still come. */
	let held: PointerEvent | null = null;
	const hands = createHands();
	let isSpacePanning = false;
	/** The waiting picture that is being uploaded, whichever board it is for. */
	let uploadingImportId = '';
	/** How often the server was away when this waiting picture was to be uploaded, and until when nothing is tried. */
	let misses = { id: '', times: 0 }, pausedUntil = 0;
	let importError = '', fingerMoves = false;
	let importErrorTimer: ReturnType<typeof setTimeout> | null = null;
	let isDragHover = false;
	let pendingImportsForChannel: PendingWhiteboardImport[] = [];
	let importPreviewUrls = new Map<string, string>();
	let importPreviewCards: Array<{ id: string; fileName: string; previewUrl: string; status: 'uploading' | 'queued' }> = [];
	let textEditing = false;
	let textEditX = 0;
	let textEditY = 0;
	let textEditAngle = 0;
	let textEditValue = '';
	let textEditPlacement: TextPlacement | null = null;
	// Non-null while re-editing an existing element (double-click): commit
	// updates that element instead of creating a new one.
	let textEditExistingId: string | null = null;
	let textEditIsCode = false;
	let textEditFontSize = 16;
	/** The ink of the text: the paper under it is light in every theme. */
	let textEditColor = '#111111';
	let textEditFontFamily = 'sans-serif';
	let pasteCount = 0;
	/** Where things were pasted last, and how often there. */
	let pastedAt: { x: number; y: number; times: number } | null = null;
	let resizeObserver: ResizeObserver;
	/** The board is no longer on screen here. What is still under way does nothing more. */
	let closed = false;
	let renderScheduled = false;
	let baseDirty = false;
	/** The zoom the board was last drawn with. While it changes the layers are only stretched, and drawn sharp when it rests. */
	let drawnZoom = 0;
	let sharp = true;
	let zoomRests: ReturnType<typeof setTimeout> | null = null;
	let overlayDirty = false;
	// While a RASTER stroke is active its dabs land in the layer bitmap, so the
	// base canvas must keep updating — but only inside the stroke's dirty rect
	// (clipped). Vector-tool previews never touch the base until pointer-up.
	let rasterStrokeActive = false;
	// Hi-dpi cap: backing-store pixels scale quadratically with devicePixelRatio,
	// which made drawing lag on high-res monitors (4x fill at dpr 2 vs a 1x
	// laptop). 1.5 keeps lines crisp while quartering worst-case fill cost.
	const MAX_CANVAS_DPR = 1.5;
	let lastPointerX = 0;
	let lastPointerY = 0;
	let renderSamples = 0;
	let renderTotalMs = 0;
	let overlaySamples = 0;
	let overlayTotalMs = 0;

	function updateSize() {
		if (!containerEl) return;
		const rect = containerEl.getBoundingClientRect();
		canvasWidth = rect.width;
		canvasHeight = rect.height;
		dpr = Math.min(window.devicePixelRatio || 1, MAX_CANVAS_DPR);
		for (const c of [baseCanvas, interactionCanvas]) {
			if (!c) continue;
			c.width = canvasWidth * dpr;
			c.height = canvasHeight * dpr;
			c.style.width = `${canvasWidth}px`;
			c.style.height = `${canvasHeight}px`;
		}
		requestRender();
	}
	function requestRender() {
		baseDirty = true;
		overlayDirty = true;
		scheduleRender();
	}
	function requestOverlayRender() {
		overlayDirty = true;
		scheduleRender();
	}
	function scheduleRender() {
		if (renderScheduled) return;
		renderScheduled = true;
		animFrameId = requestAnimationFrame(render);
	}
	function render() {
		renderScheduled = false;
		if (!baseCanvas || !interactionCanvas) return;
		if (baseDirty) {
			renderBase();
			baseDirty = false;
		}
		if (overlayDirty) {
			renderOverlay();
			overlayDirty = false;
		}
	}
	function renderBase() {
		const baseStartedAt = typeof performance !== 'undefined' ? performance.now() : 0;
		const vp = get(viewport);
		const els = get(elements);
		const baseCtx = baseCanvas.getContext('2d')!;
		baseCtx.save();
		baseCtx.scale(dpr, dpr);
		// Active raster stroke: clip the whole recomposite (clear + layers) to
		// the stroke's dirty rect so untouched board regions keep last frame's
		// pixels. This is the Krita-style tile/dirty-rect compositing win.
		let strokeClip: { x: number; y: number; w: number; h: number } | null = null;
		if (rasterStrokeActive && currentInteraction && sharp) {
			const bs = get(boardStore);
			const bounds = getRasterStrokeDirtyBounds(bs.activeLayerId);
			if (bounds) {
				const STROKE_PAD = 64;
				const sx0 = (bounds.minX - STROKE_PAD - vp.x) * vp.zoom;
				const sy0 = (bounds.minY - STROKE_PAD - vp.y) * vp.zoom;
				const sx1 = (bounds.maxX + STROKE_PAD - vp.x) * vp.zoom;
				const sy1 = (bounds.maxY + STROKE_PAD - vp.y) * vp.zoom;
				strokeClip = {
					x: Math.max(0, Math.floor(sx0)),
					y: Math.max(0, Math.floor(sy0)),
					w: Math.min(canvasWidth, Math.ceil(sx1)) - Math.max(0, Math.floor(sx0)),
					h: Math.min(canvasHeight, Math.ceil(sy1)) - Math.max(0, Math.floor(sy0))
				};
				if (strokeClip.w <= 0 || strokeClip.h <= 0) strokeClip = null;
			}
		}
		if (strokeClip) {
			baseCtx.beginPath();
			baseCtx.rect(strokeClip.x, strokeClip.y, strokeClip.w, strokeClip.h);
			baseCtx.clip();
		}
		baseCtx.clearRect(0, 0, canvasWidth, canvasHeight);
		// Canvas background color
		if (paperColor || $boardStore.canvasBgColor) {
			baseCtx.fillStyle = paperColor || $boardStore.canvasBgColor;
			baseCtx.fillRect(0, 0, canvasWidth, canvasHeight);
		}
		if (showGrid) renderPaperPattern(baseCtx, vp, canvasWidth, canvasHeight, paperPattern, paperColor === '#172326', { spacing: paperSpacing, color: paperGuideColor, opacity: paperGuideOpacity });
		const currentLayers = get(layers);
		const look = flowLook(els, paperUnder(), flow.shown);
		if (currentLayers.length > 0) {
			sharp = renderLayersWithBlend(baseCtx, els, vp, currentLayers, canvasWidth, canvasHeight, dpr, look, vp.zoom !== drawnZoom);
			drawnZoom = vp.zoom;
			if (zoomRests) clearTimeout(zoomRests);
			zoomRests = sharp ? null : setTimeout(requestRender, 120);
		} else {
			renderElements(baseCtx, els, vp, currentLayers, look);
		}
		baseCtx.restore();
		if (baseStartedAt > 0 && typeof window !== 'undefined' && window.localStorage.getItem('wabi.whiteboard.perf') === '1') {
			renderSamples += 1;
			renderTotalMs += performance.now() - baseStartedAt;
			if (renderSamples % 60 === 0) {
				console.debug('[WhiteboardPerf] render', { samples: renderSamples, avgMs: renderTotalMs / renderSamples, elements: els.length, layers: currentLayers.length });
			}
		}
	}
	function renderOverlay() {
		const overlayStartedAt = typeof performance !== 'undefined' ? performance.now() : 0;
		const vp = get(viewport);
		const els = get(elements);
		const sel = get(selection);
		const intCtx = interactionCanvas.getContext('2d')!;
		intCtx.save();
		intCtx.scale(dpr, dpr);
		intCtx.clearRect(0, 0, canvasWidth, canvasHeight);
		if (currentInteraction) {
			const preview = currentInteraction.getPreview();
			if (preview) renderDrawPreview(intCtx, preview, vp);
			const selRect = currentInteraction.getSelectionRect();
			if (selRect) renderSelectionRect(intCtx, selRect, vp);
			const guides = currentInteraction.getGuides?.();
			if (guides?.length) renderGuides(intCtx, guides, vp);
		}
		if (sel.size > 0) {
			const currentLayers = get(layers);
			const selectedEls = els.filter((e) => sel.has(e.id) && currentLayers.find((layer) => layer.id === e.layerId)?.visible !== false);
			const frame = frameOf(movableOf(selectedEls));
			if (frame) {
				renderSelectionBox(intCtx, frame, vp);
				// The flow tool does not size or turn; its own handles are there instead.
				if (get(activeTool) !== 'flow' && !readOnly) renderHandles(intCtx, getSelectionHandles(frame, vp));
			}
		}
		renderFlowOverlay(intCtx, els, sel, vp);
		if (remoteCursors.length > 0) {
			const displayed = [...cursorDisplay.values()].map((cursor) => ({
				userId: cursor.userId,
				username: cursor.username,
				color: cursor.color,
				x: cursor.x,
				y: cursor.y
			}));
			renderRemoteCursors(intCtx, displayed, vp);
		}
		intCtx.restore();
		if (overlayStartedAt > 0 && typeof window !== 'undefined' && window.localStorage.getItem('wabi.whiteboard.perf') === '1') {
			overlaySamples += 1;
			overlayTotalMs += performance.now() - overlayStartedAt;
			if (overlaySamples % 60 === 0) {
				console.debug('[WhiteboardPerf] overlay', { samples: overlaySamples, avgMs: overlayTotalMs / overlaySamples, elements: els.length });
			}
		}
	}

	/** What the signs of a flow map lie on. Where the background was cleared, the app shows through. */
	function paperUnder(): string {
		const own = paperColor || get(boardStore).canvasBgColor;
		if (own) return own;
		const behind = getComputedStyle(containerEl.closest('.whiteboard-shell') ?? containerEl).backgroundColor;
		return /, 0\)$/.test(behind) ? '' : behind;
	}

	/** What is not part of the board: dots on their way, hints, the handles that pull out a link. */
	function renderFlowOverlay(ctx: CanvasRenderingContext2D, els: BoardElement[], sel: Set<string>, vp: { x: number; y: number; zoom: number }): void {
		if (!els.some(isFlowNode)) return;
		const hidden = new Set(get(layers).filter((layer) => layer.visible === false).map((layer) => layer.id));
		const nodes = els.filter(isFlowNode).filter((el) => !hidden.has(el.layerId));
		const links = placeFlowLinks(els).filter(isFlowLink).filter((el) => !hidden.has(el.layerId));
		ctx.save();
		ctx.scale(vp.zoom, vp.zoom);
		ctx.translate(-vp.x, -vp.y);
		const look = flowLook(els, paperUnder(), flow.shown);
		for (const link of links) if (sel.has(link.id)) drawFlowLinkSelected(ctx, link);
		for (const el of nodes) if (sel.has(el.id) && !el.rotation) drawFlowWords(ctx, el, look);
		if (flow.flight && !still) {
			const along = (performance.now() - flow.flight.at) / FLOW_TRAVEL_MS;
			drawFlowDots(ctx, links, flow.flight.moved, flowThings(links, nodes), along, look.paper);
		}
		if (links.length) {
			const nowhere = leadsNowhere(readFlowMap(els));
			const piling = flow.shown ? pilingUp(flow.shown) : new Set<string>();
			for (const el of nodes) {
				const hints: FlowHint[] = [];
				if (piling.has(el.id)) hints.push({ text: $_('wb.flow_piling'), tone: 'alert' });
				if (nowhere.has(el.id)) hints.push({ text: $_('wb.flow_nowhere'), tone: 'warn' });
				if (hints.length) drawFlowHints(ctx, el, hints, look, vp.zoom);
			}
		}
		if (!readOnly && get(activeTool) === 'flow') for (const el of flowHandleParts(els)) drawFlowHandle(ctx, flowSpots(els).get(el.id)!, vp.zoom);
		ctx.restore();
		if (flow.flight && !still) requestAnimationFrame(requestOverlayRender);
	}
	$: still = $profileOsReducedMotion || $accessibilityReducedMotion;
	// The numbers are in the drawing of the layer, the dots are above it.
	$: flow.shown, requestRender();
	$: flow.flight, still, readOnly, $activeTool, $_, requestOverlayRender();
	$: paperColor, $boardStore.canvasBgColor, requestRender();
	$: setFlowMostWords((n) => $_('flow.at_most', { values: { n: String(n) } })), requestRender();
	$: setFlowNames({ source: $_('wb.flow_source'), store: $_('wb.flow_store'), step: $_('wb.flow_step'), exit: $_('wb.flow_exit'), goal: $_('wb.flow_goal') });

	const unsubEls = elements.subscribe(() => requestRender());
	const unsubVp = viewport.subscribe(() => requestRender());
	const unsubSel = selection.subscribe(() => requestRender());
	$: remoteCursors, syncCursorTargets();
	$: pendingImportsForChannel = $whiteboardPendingImports[channelId] || [];
	$: $whiteboardPendingImports, channelId, boardId, syncReady, $boardSyncReady, readOnly, void maybeProcessPendingImports();
	$: showGrid, paperPattern, paperColor, paperSpacing, paperGuideColor, paperGuideOpacity, requestRender();
	$: syncImportPreviews(pendingImportsForChannel);
	$: importPreviewCards = pendingImportsForChannel.slice(0, 3).map((item) => ({ id: item.id, fileName: item.file.name, previewUrl: importPreviewUrls.get(item.id) || '', status: item.id === uploadingImportId ? 'uploading' : 'queued' }));

	function syncCursorTargets(): void {
		const seen = new Set<string>();
		for (const cursor of remoteCursors) {
			seen.add(cursor.userId);
			const existing = cursorDisplay.get(cursor.userId);
			if (existing) {
				existing.username = cursor.username;
				existing.color = cursor.color;
				existing.tx = cursor.x;
				existing.ty = cursor.y;
			} else {
				cursorDisplay.set(cursor.userId, {
					userId: cursor.userId,
					username: cursor.username,
					color: cursor.color,
					x: cursor.x,
					y: cursor.y,
					tx: cursor.x,
					ty: cursor.y
				});
			}
		}
		for (const id of [...cursorDisplay.keys()]) {
			// An arrow is off the board only when that is drawn again.
			if (!seen.has(id) && cursorDisplay.delete(id)) requestOverlayRender();
		}
		if (cursorDisplay.size > 0 && !cursorAnimId) {
			cursorAnimId = requestAnimationFrame(stepCursors);
		}
	}

	function stepCursors(): void {
		cursorAnimId = 0;
		let moving = false;
		for (const cursor of cursorDisplay.values()) {
			const dx = cursor.tx - cursor.x;
			const dy = cursor.ty - cursor.y;
			if (Math.abs(dx) < 0.35 && Math.abs(dy) < 0.35) {
				cursor.x = cursor.tx;
				cursor.y = cursor.ty;
				continue;
			}
			cursor.x += dx * 0.28;
			cursor.y += dy * 0.28;
			moving = true;
		}
		requestOverlayRender();
		if (moving) {
			cursorAnimId = requestAnimationFrame(stepCursors);
		}
	}

	function makeToolEvent(e: PointerEvent): ToolPointerEvent {
		const rect = interactionCanvas.getBoundingClientRect();
		const sx = e.clientX - rect.left;
		const sy = e.clientY - rect.top;
		const vp = get(viewport);
		const board = screenToBoard(sx, sy, vp);
		// Browsers report pointer pressure 0.5 for mouse by spec — coerce to 1
		// so mouse strokes render at full width instead of 70%.
		const isMouse = e.pointerType === 'mouse';
		const pressure = isMouse ? 1 : (e.pressure || 0.5);
		return { boardX: board.x, boardY: board.y, screenX: sx, screenY: sy, pressure, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey || e.metaKey, altKey: e.altKey, button: e.button, touch: e.pointerType === 'touch' };
	}
	const whyNotOn = ({ name, visible, locked }: WhiteboardLayer): string =>
		$_(visible === false ? 'wb.layer_is_hidden' : locked ? 'wb.layer_is_locked' : 'wb.layer_content_is_locked', { values: { name } });
	const toolNow = (): string => isSpacePanning ? 'pan' : get(activeTool);
	const onlyMoves = (e: PointerEvent): boolean => hands.onlyMoves(e, toolNow() !== 'select' && toolNow() !== 'pan');
	/** Two fingers, the wheel, and one finger when a pen draws. */
	function look({ factor, from, to }: Step): void {
		if (hands.resting()) return;
		const vp = get(viewport), zoom = clampZoom(vp.zoom * factor);
		boardStore.setViewport({ zoom, x: vp.x + from.x / vp.zoom - to.x / zoom, y: vp.y + from.y / vp.zoom - to.y / zoom });
	}
	function handlePointerDown(e: PointerEvent) {
		const touch = e.pointerType === 'touch';
		// It has to be heard when it leaves, also beside the window and where it may not draw.
		if (e.pointerType === 'pen' && e.isTrusted) try { interactionCanvas.setPointerCapture(e.pointerId); } catch { /* it has left already */ }
		// A press that closed a card of the tools was for that.
		if (e.defaultPrevented || textEditing || (touch && hands.resting())) return;
		containerEl?.focus();
		// Words marked elsewhere would stay so, and be what Ctrl+C takes.
		window.getSelection()?.removeAllRanges();
		if (currentInteraction || held) {
			// A second finger is not for the tool. A pen is, whatever the hand under it has begun.
			if (e.pointerType !== 'pen' && e.pointerId !== (held?.pointerId ?? hand.pointer)) return;
			letGo();
		}
		if (touch && onlyMoves(e)) {
			if (!readOnly && firstToMove()) {
				// Not where the app says such things: on a phone that is over the tools.
				fingerMoves = true;
				setTimeout(() => { fingerMoves = false; }, 10_000);
			}
			return;
		}
		if (touch) held = e;
		else begin(e);
	}
	function begin(e: PointerEvent) {
		const at = makeToolEvent(e), { undoStack, selection: selected } = get(boardStore);
		hand = { pointer: e.pointerId, tool: '', since: performance.now(), from: at, at, undo: undoStack, selection: selected };
		if (e.button === 1) {
			e.preventDefault();
			const panHandler = getToolHandler('pan');
			currentInteraction = panHandler.onPointerDown(at);
			interactionCanvas.setPointerCapture(e.pointerId);
			return;
		}
		const eraserEnd = isEraserEnd(e);
		if (e.button !== 0 && !eraserEnd) return;
		const toolType = eraserEnd ? 'eraser' : isSpacePanning ? 'pan' : get(activeTool);
		if (readOnly && (drawingTools.has(toolType) || toolType === 'eraser')) return;
		const editingLayer = get(boardStore).layers.find(layer => layer.id === get(boardStore).activeLayerId);
		if ((drawingTools.has(toolType) || toolType === 'eraser') && editingLayer) {
			const { visible, locked, lockPixels, mode } = editingLayer;
			// Shapes are erased on every layer that shows, and flow parts find one for themselves.
			const all = get(boardStore).layers, flowLayer = toolType === 'flow' && all.find(({ id }) => id === resolveFlowLayerId(all, editingLayer.id));
			const hidden = visible === false && !(flowLayer && layerAllowsNewContent(flowLayer)) && (toolType !== 'eraser' || mode === 'raster');
			// The pen says why nothing comes out of it.
			if (hidden || locked || lockPixels) return setImportError(whyNotOn(hidden ? editingLayer : { ...editingLayer, visible: true }));
		}
		const handler = getToolHandler(toolType);
		hand.tool = toolType;
		currentInteraction = handler.onPointerDown(at);
		// Pen/eraser only mutate the base canvas mid-stroke on RASTER layers
		// (same condition createPenTool/createEraserTool use to pick their
		// raster variants). Vector-mode strokes preview on the overlay and
		// commit once on pointer-up.
		const bs = get(boardStore);
		const activeLayer = bs.layers.find((layer) => layer.id === bs.activeLayerId);
		rasterStrokeActive =
			activeLayer?.mode === 'raster' && (toolType === 'pen' || toolType === 'eraser');
		if (currentInteraction && e.isTrusted) try { interactionCanvas.setPointerCapture(e.pointerId); } catch { /* the finger has left already */ }
		requestRender();
	}
	function handlePointerMove(e: PointerEvent) {
		const here = makeToolEvent(e);
		lastPointerX = here.screenX;
		lastPointerY = here.screenY;
		if (held?.pointerId === e.pointerId && !tapTools.has(toolNow()) && Math.hypot(e.clientX - held.clientX, e.clientY - held.clientY) >= FINGER_STARTS) startHeld();
		if (currentInteraction && e.pointerId === hand.pointer) {
			hand.at = here;
			// Coalesced events: browsers sample pointers faster than frames
			// (~125-1000Hz vs 60fps). Feed every raw sample to the tool so
			// strokes stay smooth, then repaint ONCE this frame.
			const events = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
			if (events.length > 0) {
				for (const ce of events) currentInteraction.onPointerMove(makeToolEvent(ce));
			} else {
				currentInteraction.onPointerMove(here);
			}
			if (rasterStrokeActive) {
				requestRender();
			} else {
				// Vector previews draw on the interaction canvas only — the
				// base board hasn't changed until pointer-up. Skip the
				// expensive full-board recomposite per mouse tick.
				requestOverlayRender();
			}
		}
		if (boardId) broadcastCursor(boardId, { x: here.boardX, y: here.boardY, username, color: userColor });
	}
	function startHeld() {
		const first = held;
		held = null;
		if (first) begin(first);
	}
	function handlePointerUp(e: PointerEvent) {
		if (held?.pointerId === e.pointerId) {
			const { clientX, clientY } = held;
			startHeld();
			// A stroke so short that it had not begun yet is one all the same. A tap is one dot.
			if (hand.tool === 'pen' && Math.hypot(e.clientX - clientX, e.clientY - clientY) >= 2) currentInteraction?.onPointerMove(makeToolEvent(e));
		}
		if (currentInteraction && e.pointerId === hand.pointer) endInteraction(makeToolEvent(e));
	}
	function handlePointerCancel(e: PointerEvent) {
		if (held?.pointerId === e.pointerId) held = null;
		// Paint is on the layer already, so the others get it as well.
		if (currentInteraction && e.pointerId === hand.pointer) endInteraction(rasterStrokeActive ? makeToolEvent(e) : null);
	}
	/** `at`: where the hand left. Null: it did not leave, and what is not on the board yet does not get there. */
	function endInteraction(at: ToolPointerEvent | null) {
		const ends = currentInteraction;
		currentInteraction = null;
		rasterStrokeActive = false;
		if (at) ends?.onPointerUp(at);
		else ends?.stop?.();
		if (interactionCanvas.hasPointerCapture(hand.pointer)) interactionCanvas.releasePointerCapture(hand.pointer);
		requestRender();
	}
	/** Something else takes over. What the hand has just begun was meant for that, and goes again. What it was busy with longer stays. */
	function letGo() {
		held = null;
		if (!currentInteraction) return;
		const half = performance.now() - hand.since < HALF_MS, { tool, from, at, undo, selection: selected } = hand;
		// A press that stays where it is places a flow part when the finger leaves. It has not left.
		const waits = tool === 'flow' && !currentInteraction.stop && Math.hypot(at!.screenX - from!.screenX, at!.screenY - from!.screenY) <= 12;
		endInteraction(waits || (half && currentInteraction.getPreview()) ? null : at);
		if (!half) return;
		// This hand may have done nothing yet. What is older stays.
		boardStore.undoSince(undo);
		if (tool === 'select') { const there = new Set(get(boardStore).elements.map(({ id }) => id)); boardStore.select([...selected].filter((id) => there.has(id))); }
	}
	/** The next board gets nothing of what a hand does on this one. */
	function otherBoard(): void {
		held = null;
		if (currentInteraction) endInteraction(rasterStrokeActive ? hand.at : null);
	}
	function dataTransferHasImages(dataTransfer: DataTransfer | null): boolean {
		if (!dataTransfer) return false;
		if (dataTransfer.files?.length) return Array.from(dataTransfer.files).some((file) => file.type.startsWith('image/'));
		return Array.from(dataTransfer.items || []).some((item) => item.type.startsWith('image/'));
	}
	function queueFiles(files: File[], source: 'clipboard' | 'drop'): void {
		if (!channelId || readOnly) return;
		const imageFiles = files.filter((file) => file.type.startsWith('image/'));
		if (imageFiles.length === 0) return;
		for (const file of imageFiles) queueWhiteboardImport(channelId, file, source);
	}
	function syncImportPreviews(queue: PendingWhiteboardImport[]): void {
		const nextIds = new Set(queue.map((item) => item.id));
		for (const item of queue) { if (!importPreviewUrls.has(item.id)) importPreviewUrls.set(item.id, URL.createObjectURL(item.file)); }
		for (const [importId, previewUrl] of importPreviewUrls.entries()) { if (nextIds.has(importId)) continue; URL.revokeObjectURL(previewUrl); importPreviewUrls.delete(importId); }
	}
	function clearImportError(): void { importError = ''; if (importErrorTimer) { clearTimeout(importErrorTimer); importErrorTimer = null; } }
	function setImportError(message: string): void {
		importError = message;
		if (importErrorTimer) clearTimeout(importErrorTimer);
		importErrorTimer = setTimeout(() => { importError = ''; importErrorTimer = null; }, 6000);
	}
	function resolveImportLayer(item: PendingWhiteboardImport, box: BBox): { layerId: string } {
		const state = get(boardStore);
		if (item.layerId) return { layerId: resolveWhiteboardLayerId(state.layers, item.layerId) };
		if (item.layerMode === 'reference') { const layer = boardStore.ensureLayer({ id: 'layer-reference', name: 'Reference', kind: 'reference', visible: true, locked: true, opacity: 0.82 }); return { layerId: layer.id }; }
		if (item.layerMode === 'background') { const layer = boardStore.ensureLayer({ id: 'layer-background', name: 'Background', kind: 'background', visible: true, locked: true, opacity: 1 }); return { layerId: layer.id }; }
		// Default: every pasted/dropped image gets its OWN layer under what is
		// drawn, locked, so each import is independently toggleable and drawable-over.
		const name = item.file.name.replace(/\.[^.]+$/, '').slice(0, 40) || 'Image';
		return { layerId: createPasteLayer(`Image — ${name}`, box) };
	}
	async function maybeProcessPendingImports(): Promise<void> {
		const room = channelId;
		const nextImport = get(whiteboardPendingImports)[room]?.[0];
		// This canvas may show another board by the time the upload is through. The picture then waits for its own.
		const here = () => !closed && channelId === room && boardId === getChannelBoardId(room) && syncReady && !readOnly;
		if (!nextImport || uploadingImportId || Date.now() < pausedUntil || !here() || !get(boardSyncReady)) return;
		uploadingImportId = nextImport.id;
		let pause = 0;
		try {
			nextImport.upload ??= uploadWhiteboardImage(boardId, nextImport.file);
			const uploaded = await nextImport.upload;
			if (!here()) return;
			const state = get(boardStore);
			boardStore.asOneStep(() => {
				const imageEl = createWhiteboardImageElement(uploaded, state.viewport, canvasWidth || containerEl?.clientWidth || 960, canvasHeight || containerEl?.clientHeight || 640);
				stepAside(imageEl, state.elements.filter((element) => element.type === 'image'), { zoom: state.viewport.zoom, width: canvasWidth || 960, height: canvasHeight || 640 });
				const { layerId } = resolveImportLayer(nextImport, imageEl);
				const zIndex = 1 + state.elements.filter((element) => element.layerId === layerId).reduce((max, element) => Math.max(max, element.zIndex), 0);
				boardStore.placeImport({ ...imageEl, layerId, zIndex });
			});
			preloadImage(uploaded.fileUrl);
			dequeueWhiteboardImport(room, nextImport.id);
		} catch (error) {
			nextImport.upload = undefined;
			// It keeps its place in the line while the server is away.
			if (!here() || !get(boardSyncReady)) return;
			if (misses.id !== nextImport.id) misses = { id: nextImport.id, times: 0 };
			if (mayWorkLater(error) && ++misses.times < 5) { pause = misses.times * 1_500; return; }
			const why = (error as { status?: number }).status === 413 ? 'wb.import_too_large' : 'wb.import_failed';
			// The next one starts at once, and may be refused as well.
			setImportError(`${importError} ${$_(why, { values: { name: nextImport.file.name } })}`.trim());
			dequeueWhiteboardImport(room, nextImport.id);
		} finally {
			uploadingImportId = '';
			pausedUntil = Date.now() + pause;
			setTimeout(() => { pausedUntil = 0; void maybeProcessPendingImports(); }, pause);
		}
	}
	function handleKeyDown(e: KeyboardEvent) {
		if (!onScreen(containerEl)) return;
		if (textEditing) { if (e.key === 'Escape') commitTextEdit(); return; }
		if (notForBoard(e)) return;
		const ctrl = e.ctrlKey || e.metaKey;
		const way = ({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] } as Record<string, [number, number]>)[e.key];
		if (way && !ctrl && !e.altKey) {
			if (readOnly || !forThisBoard(e)) return;
			// One dot of the board, or one on screen when that is more: a step one cannot see is none.
			const step = (e.shiftKey ? 10 : 1) * Math.max(1, 1 / get(viewport).zoom);
			if (nudgeSelection(way[0] * step, way[1] * step, e.repeat)) e.preventDefault();
			return;
		}
		if (!ctrl && !e.altKey) {
			const toolMap: Record<string, ToolType> = { v: 'select', s: 'select', p: 'pen', d: 'pen', e: 'eraser', l: 'line', r: 'rect', o: 'ellipse', a: 'arrow', t: 'text', f: 'flow' };
			const key = e.key.toLowerCase();
			if (toolMap[key]) {
				if (readOnly && toolMap[key] !== 'select') return;
				e.preventDefault();
				boardStore.setTool(toolMap[key]);
				return;
			}
		}
		if (e.key === ' ' && !e.repeat) { e.preventDefault(); isSpacePanning = true; return; }
		if (e.key === 'Delete' || e.key === 'Backspace') { if (readOnly) return; const sel = get(selection); if (sel.size > 0) { e.preventDefault(); boardStore.deleteElements([...sel]); } return; }
		if (ctrl && e.key.toLowerCase() === 'z') {
			if (readOnly) return;
			e.preventDefault();
			if (e.shiftKey) boardStore.redo(); else boardStore.undo();
			return;
		}
		if (ctrl && e.key.toLowerCase() === 'y') { if (readOnly) return; e.preventDefault(); boardStore.redo(); return; }
		if (ctrl && e.key.toLowerCase() === 'a') { e.preventDefault(); boardStore.selectAll(); return; }
		if (ctrl && e.key.toLowerCase() === 'd') { if (readOnly) return; const sel = get(selection); if (sel.size > 0) { e.preventDefault(); boardStore.duplicateElements([...sel]); } return; }
		if (e.key === 'Escape') { boardStore.clearSelection(); boardStore.setTool('select'); return; }
	}
	function handleKeyUp(e: KeyboardEvent) { if (e.key === ' ') isSpacePanning = false; }

	const unsubTextPlacement = onTextPlacement((placement) => {
		const vp = get(viewport);
		const screen = { x: (placement.x - vp.x) * vp.zoom, y: (placement.y - vp.y) * vp.zoom };
		textEditing = true; textEditX = screen.x; textEditY = screen.y; textEditValue = ''; textEditAngle = 0;
		textEditPlacement = placement; textEditExistingId = null; textEditIsCode = false;
		textEditFontSize = placement.style.fontSize || 16;
		textEditColor = placement.style.strokeColor || '#111111';
		textEditFontFamily = placement.style.fontFamily || 'sans-serif';
		requestAnimationFrame(() => { if (textOverlay) textOverlay.focus(); });
	});

	// Double-click on a text/code element reopens the editor prefilled.
	function handleDoubleClick(e: MouseEvent) {
		if (textEditing || readOnly) return;
		const rect = interactionCanvas.getBoundingClientRect();
		const vp = get(viewport);
		const board = screenToBoard(e.clientX - rect.left, e.clientY - rect.top, vp);
		const state = get(boardStore);
		const tolerance = 6 / vp.zoom;
		const part = pickElement(state.elements, board.x, board.y, tolerance, state.layers);
		if (isFlowNode(part)) {
			boardStore.select([part.id]);
			flowNameWanted.set(true);
			return;
		}
		// Top-most first; layer lock does not block an explicit edit intent,
		// element lock does.
		const sorted = [...state.elements].sort((a, b) => b.zIndex - a.zIndex);
		for (const el of sorted) {
			if (el.type !== 'text' && el.type !== 'code') continue;
			const layer = state.layers.find((candidate) => candidate.id === el.layerId);
			if (layer && layer.visible === false) continue;
			if (el.locked) continue;
			if (!hitTestElement(el, board.x, board.y, tolerance)) continue;
			// Its first letter stays where it is, also when it is turned.
			const screenPos = boardToScreen(...cornerOf(el), vp);
			textEditing = true; textEditX = screenPos.x; textEditY = screenPos.y; textEditAngle = angleOf(el);
			textEditExistingId = el.id;
			textEditIsCode = el.type === 'code';
			textEditPlacement = null;
			if (el.type === 'text') {
				textEditValue = el.text;
				textEditFontSize = el.fontSize || 16;
				textEditColor = el.strokeColor || '#111111';
				textEditFontFamily = el.fontFamily || 'sans-serif';
			} else {
				textEditValue = el.code;
				textEditFontSize = el.fontSize || 13;
				textEditFontFamily = 'monospace';
			}
			boardStore.select([el.id]);
			requestAnimationFrame(() => { if (textOverlay) textOverlay.focus(); });
			return;
		}
	}

	/** Where the first letter is. */
	function cornerOf(el: BoardElement): [number, number] {
		const { x, y } = turned(el, middleOf(el), angleOf(el));
		return [x, y];
	}
	/** A thing turns around its middle, and that moves when the text gets longer. So the thing moves to keep its first letter where it is. */
	function keepsCorner(el: BoardElement | undefined, { width, height }: { width: number; height: number }): { x?: number; y?: number } {
		if (!el || !angleOf(el)) return {};
		const [x, y] = cornerOf(el), middle = turned({ x: x + width / 2, y: y + height / 2 }, { x, y }, angleOf(el));
		return { x: roundFine(middle.x - width / 2), y: roundFine(middle.y - height / 2) };
	}

	function commitTextEdit() {
		const value = textEditValue;
		if (textEditExistingId) {
			const id = textEditExistingId;
			if (value.trim()) {
				if (textEditIsCode) {
					const measures = buildCodeElement({ id, x: 0, y: 0, zIndex: 0, layerId: '', code: value, language: '', fontSize: textEditFontSize });
					const existing = get(boardStore).elements.find((el) => el.id === id) as CodeElement | undefined;
					boardStore.updateElement(id, {
						...keepsCorner(existing, measures),
						code: value,
						fontSize: textEditFontSize,
						width: measures.width,
						height: measures.height,
						language: existing?.language || ''
					});
				} else {
					const measures = buildTextElement({ id, x: 0, y: 0, zIndex: 0, layerId: '', text: value, fontSize: textEditFontSize, fontFamily: textEditFontFamily, strokeColor: '#111111', strokeWidth: 1, fillColor: 'transparent' });
					const existing = get(boardStore).elements.find((el) => el.id === id);
					boardStore.updateElement(id, { ...keepsCorner(existing, measures), text: value, width: measures.width, height: measures.height });
				}
			} else {
				boardStore.deleteElements([id]);
			}
			textEditing = false; textEditExistingId = null; textEditPlacement = null;
			return;
		}
		if (!textEditPlacement) { textEditing = false; return; }
		const text = textEditValue.trim();
		if (text) {
			const style = textEditPlacement.style;
			const el = buildTextElement({
				id: textEditPlacement.elementId,
				x: textEditPlacement.x,
				y: textEditPlacement.y,
				zIndex: textEditPlacement.maxZ,
				layerId: textEditPlacement.layerId,
				text,
				fontSize: style.fontSize || 16,
				fontFamily: style.fontFamily || 'sans-serif',
				fontId: style.fontId,
				strokeColor: style.strokeColor,
				strokeWidth: style.strokeWidth,
				fillColor: style.fillColor
			});
			boardStore.addElement(el);
		}
		textEditing = false; textEditPlacement = null;
	}

	/**
	 * Create a dedicated layer for a pasted item (kind reference, locked), under
	 * what is drawn — paste something, then draw on it. Falls back to the active layer
	 * at the layer cap.
	 */
	function createPasteLayer(name: string, box: BBox): string {
		const state = get(boardStore);
		if (state.layers.length >= MAX_WHITEBOARD_LAYERS) {
			return resolveWritableWhiteboardLayerId(state.layers, state.activeLayerId);
		}
		const created = boardStore.addLayer({ name, kind: 'reference', visible: true, locked: true, opacity: 1, order: orderForNew(box, state.elements, state.layers, state.viewport.zoom) });
		return created.id;
	}

	function pasteTextAsElement(rawText: string): void {
		const text = stripDangerousClipboardText(rawText);
		const { plan, tooLarge } = planPaste(text);
		if (tooLarge) { setImportError($_('wb.paste_too_large', { values: tooLarge })); return; }
		if (!plan) return;
		const state = get(boardStore);
		const vp = state.viewport;
		pasteCount += 1;
		const { fontSize = 16, fontFamily = 'sans-serif', fontId, strokeColor, strokeWidth, fillColor } = state.style;
		const at = { id: generateElementId(), x: 0, y: 0, zIndex: 1, layerId: '' };
		const el = plan.kind === 'code'
			? buildCodeElement({ ...at, code: text, language: plan.language, fontSize: 13 })
			: buildTextElement({ ...at, text: text.trim(), fontSize, fontFamily, fontId, strokeColor, strokeWidth, fillColor });
		el.x = vp.x + (canvasWidth || containerEl?.clientWidth || 960) / vp.zoom / 2 - el.width / 2;
		el.y = vp.y + (canvasHeight || containerEl?.clientHeight || 640) / vp.zoom / 2 - el.height / 2;
		// One undo step for the whole paste (layer + element).
		boardStore.asOneStep(() => {
			const layerId = createPasteLayer(suggestPasteLayerName(plan, pasteCount), el);
			const zIndex = 1 + state.elements.filter((element) => element.layerId === layerId).reduce((max, element) => Math.max(max, element.zIndex), 0);
			boardStore.placeImport({ ...el, layerId, zIndex });
		});
	}

	/** Whoever marks words somewhere on the page wants those, and next to the board there can be a chat. */
	function handleCopy(e: ClipboardEvent, cut = false) {
		copiedElsewhere();
		if (!e.clipboardData || textEditing || !forThisBoard(e) || window.getSelection()?.toString()) return;
		let state = get(boardStore);
		if (cut && !readOnly) {
			// What stays on the board because of a lock is not cut out, and would be there twice after pasting.
			const goes = mayErase(state, state.selection), held = !goes.length && state.elements.find(({ id }) => state.selection.has(id));
			const layer = held && state.layers.find(({ id }) => id === held.layerId);
			if (layer) { e.preventDefault(); return setImportError(whyNotOn({ ...layer, visible: true })); }
			state = { ...state, selection: new Set(goes) };
		}
		const taken = putInClipboard(e.clipboardData, boardId, state);
		if (!taken.length) return;
		e.preventDefault();
		if (cut && !readOnly) boardStore.deleteElements(taken);
	}

	/** A button somewhere else on the page may have copied something, and nobody says so. */
	function pressed(event: PointerEvent | KeyboardEvent): void {
		if (!('key' in event) ? !pressedAt(event.target) : ['Enter', ' '].includes(event.key) && !forThisBoard(event)) copiedElsewhere();
	}

	function copySelected(): void {
		// The same event as with Ctrl+C, where the browser gives one.
		let went = false;
		const ours = (e: ClipboardEvent) => { if (e.clipboardData) { went = putInClipboard(e.clipboardData, boardId, get(boardStore)).length > 0; e.preventDefault(); e.stopImmediatePropagation(); } };
		window.addEventListener('copy', ours, true);
		try { document.execCommand('copy'); } catch { /* not every browser has it */ }
		window.removeEventListener('copy', ours, true);
		if (!went) copyByButton(boardId, get(boardStore));
	}
	async function pasteCopied(): Promise<void> {
		const forThis = boardId, found = await pasteByButton();
		if (closed || boardId !== forThis || readOnly) return;
		// The finger was on the button, and not where it should go.
		[lastPointerX, lastPointerY] = [0, 0];
		if (!found) setImportError($_('wb.paste_empty'));
		else if (typeof found === 'string') pasteTextAsElement(found);
		else if (found instanceof File) queueFiles([found], 'clipboard');
		else void pasteThings(found);
	}

	/** Where the pointer is over the board, or else the middle of it. Pasted there again, it lies a bit aside. */
	function pasteSpot(): { x: number; y: number } {
		const over = lastPointerX > 0 && lastPointerY > 0 && lastPointerX < canvasWidth && lastPointerY < canvasHeight;
		const vp = get(viewport), spot = screenToBoard(over ? lastPointerX : canvasWidth / 2, over ? lastPointerY : canvasHeight / 2, vp);
		pastedAt = pastedAt && pastedAt.x === spot.x && pastedAt.y === spot.y ? { ...spot, times: pastedAt.times + 1 } : { ...spot, times: 0 };
		return { x: spot.x + pastedAt.times * 20 / vp.zoom, y: spot.y + pastedAt.times * 20 / vp.zoom };
	}

	async function pasteThings(carried: Carried): Promise<void> {
		const { layers, activeLayerId } = get(boardStore), layer = layers.find(({ id }) => id === activeLayerId);
		if (layer && !layerAllowsNewContent(layer)) return setImportError(whyNotOn(layer));
		const forThis = boardId;
		let spot = pasteSpot();
		const { elements: things, missing } = await forBoard(carried, forThis);
		if (closed || boardId !== forThis || readOnly) return;
		const box = getSelectionBBox(movableOf(things));
		// A copy that covers what it was made of looks as if nothing had happened.
		if (box && things.some(({ id }) => get(boardStore).elements.some((one) => one.id === id)) && Math.hypot(spot.x - box.x - box.width / 2, spot.y - box.y - box.height / 2) < 5) spot = pasteSpot();
		if (box) boardStore.pasteElements(things, spot.x - box.x - box.width / 2, spot.y - box.y - box.height / 2);
		if (box) boardStore.setTool('select');
		if (missing) setImportError($_('wb.paste_missing', { values: { count: missing } }));
	}

	async function handlePaste(e: ClipboardEvent) {
		if (readOnly || textEditing || !forThisBoard(e)) return;
		const items = e.clipboardData?.items;
		if (!items) return;
		const carried = takeFromClipboard(e.clipboardData!);
		if (carried) {
			e.preventDefault();
			return void pasteThings(carried);
		}
		for (const item of items) {
			if (item.type.startsWith('image/')) {
				e.preventDefault();
				const file = item.getAsFile();
				if (!file) continue;
				queueFiles([file], 'clipboard');
				return;
			}
		}
		const textItem = Array.from(items).find((item) => item.type === 'text/plain');
		if (textItem) {
			e.preventDefault();
			const text = e.clipboardData?.getData('text/plain') || '';
			if (text.trim()) pasteTextAsElement(text);
		}
	}
	function handleDragEnter(event: DragEvent) { if (readOnly || !dataTransferHasImages(event.dataTransfer)) return; event.preventDefault(); isDragHover = true; }
	function handleDragOver(event: DragEvent) { if (readOnly || !dataTransferHasImages(event.dataTransfer)) return; event.preventDefault(); isDragHover = true; }
	function handleDragLeave(event: DragEvent) { if ((event.currentTarget as HTMLElement | null)?.contains(event.relatedTarget as Node | null)) return; isDragHover = false; }
	function handleDrop(event: DragEvent) { if (readOnly || !dataTransferHasImages(event.dataTransfer)) return; event.preventDefault(); isDragHover = false; queueFiles(Array.from(event.dataTransfer?.files || []), 'drop'); }

	$: cursorStyle = (() => {
		if (isSpacePanning) return 'grab';
		if ($activeTool === 'select' && $selection.size > 0 && !readOnly) {
			// Check if pointer is over a resize/rotate handle
			const selEls = movableOf($elements.filter((e) => $selection.has(e.id)));
			const frame = frameOf(selEls);
			if (frame) {
				const handles = getSelectionHandles(frame, $viewport);
				const hit = hitTestHandle(handles, lastPointerX, lastPointerY, 22);
				if (hit) {
					if (hit.position === 'rotate') return 'url("data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' width=\'16\' height=\'16\'%3E%3Ccircle cx=\'8\' cy=\'8\' r=\'6\' fill=\'none\' stroke=\'%236366f1\' stroke-width=\'1.5\'/%3E%3Cpath d=\'M8 2 L8 4 M8 12 L8 14 M2 8 L4 8 M12 8 L14 8\' stroke=\'%236366f1\' stroke-width=\'1.5\' fill=\'none\'/%3E%3C/svg%3E") 8 8, auto';
					return handleCursor(hit.position, frame.angle);
				}
			}
		}
		const tool = $activeTool;
		const handler = getToolHandler(tool);
		return handler.cursor;
	})();

	onMount(() => {
		resizeObserver = new ResizeObserver(updateSize); resizeObserver.observe(containerEl); updateSize();
		if (boardId) { setActiveFontScope(boardId); void loadFontsForBoard(boardId); }
	});
	const unsubFontsLoaded = onFontsLoaded(() => requestRender());
	$: if (boardId) { setActiveFontScope(boardId); void loadFontsForBoard(boardId); boardOpened(); otherBoard(); }
	onDestroy(() => {
		closed = true;
		copiedElsewhere();
		resizeObserver?.disconnect();
		cancelAnimationFrame(animFrameId);
		if (cursorAnimId) cancelAnimationFrame(cursorAnimId);
		unsubEls(); unsubVp(); unsubSel(); unsubTextPlacement(); unsubFontsLoaded();
		if (zoomRests) clearTimeout(zoomRests);
		clearImportError();
		for (const previewUrl of importPreviewUrls.values()) URL.revokeObjectURL(previewUrl);
		importPreviewUrls.clear();
	});

	function handleTextKeydown(e: KeyboardEvent) {
		if (e.key === 'Escape') commitTextEdit();
		if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commitTextEdit(); }
	}
</script>

<svelte:window on:blur={copiedElsewhere} on:pointerup|capture={hands.left} on:pointercancel|capture={hands.left} on:pointerdown|capture={pressed} on:keydown|capture={pressed} on:keydown={handleKeyDown} on:keyup={handleKeyUp} on:copy={handleCopy} on:cut={(event) => handleCopy(event, true)} on:paste={handlePaste} />

<div class="whiteboard-canvas-container" bind:this={containerEl} role="region" aria-label={$_('wb.canvas_label')} on:dragenter={handleDragEnter} on:dragover={handleDragOver} on:dragleave={handleDragLeave} on:drop={handleDrop} tabindex="-1">
	<canvas bind:this={baseCanvas} class="whiteboard-layer base-layer"></canvas>
	<canvas bind:this={interactionCanvas} class="whiteboard-layer interaction-layer" use:zoomGestures={{ onstep: look, ontwo: letGo, takes: (e) => hands.pressed(e) && !textEditing, drag: onlyMoves, wheel: 'move' }} style:cursor={cursorStyle} on:pointerdown={handlePointerDown} on:pointermove={handlePointerMove} on:pointerup={handlePointerUp} on:pointercancel={handlePointerCancel} on:dblclick={handleDoubleClick} on:contextmenu|preventDefault></canvas>

	<WhiteboardSelectionBar {readOnly} oncopy={copySelected} onpaste={() => void pasteCopied()} ondelete={() => boardStore.deleteElements([...get(selection)])} />

	{#if textEditing}
		<textarea bind:this={textOverlay} class="text-edit-overlay" class:is-code={textEditIsCode} style="left: {textEditX}px; top: {textEditY}px; transform: rotate({textEditAngle}rad); transform-origin: 0 0; font-size: {Math.max(11, textEditFontSize * get(viewport).zoom)}px;{textEditIsCode ? '' : ` color: ${textEditColor};`}" bind:value={textEditValue} on:blur={commitTextEdit} on:keydown={handleTextKeydown}></textarea>
	{/if}

	{#if importPreviewCards.length > 0 || importError || isDragHover || fingerMoves}
		<div class="whiteboard-import-hud">
			{#if isDragHover}<div class="whiteboard-import-overlay" role="status" aria-live="polite"><div>{$_('wb.drop_images')}</div></div>{/if}
			{#if fingerMoves}<div class="whiteboard-import-overlay" role="status"><div>{$_('wb.finger_moves')} <Icon name="note" size={16} /></div></div>{/if}
			{#if importError}<div class="whiteboard-import-overlay is-error" role="alert"><div>{importError}</div></div>{/if}
			{#if importPreviewCards.length > 0}
				<div class="whiteboard-import-queue" role="status" aria-live="polite">
					{#each importPreviewCards as importCard}
						<div class="whiteboard-import-card" class:is-active={importCard.status === 'uploading'}>
							{#if importCard.previewUrl}<img class="whiteboard-import-thumb" src={importCard.previewUrl} alt="" />{:else}<div class="whiteboard-import-thumb whiteboard-import-thumb--empty"></div>{/if}
							<div class="whiteboard-import-copy">
								<div class="whiteboard-import-name">{importCard.fileName}</div>
								<div class="whiteboard-import-meta">{importCard.status === 'uploading' ? $_('wb.import_uploading') : $_('wb.import_queued')}</div>
							</div>
						</div>
					{/each}
					{#if pendingImportsForChannel.length > importPreviewCards.length}<div class="whiteboard-import-more">{$_('wb.import_more', { values: { count: pendingImportsForChannel.length - importPreviewCards.length } })}</div>{/if}
				</div>
			{/if}
		</div>
	{/if}
</div>
