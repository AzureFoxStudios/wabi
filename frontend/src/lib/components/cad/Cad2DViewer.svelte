<script lang="ts">
	import { fetchUpload } from '$lib/fileLinks/fetchSigned';
	import { _ } from '$lib/i18n';
	import PreviewState from './PreviewState.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
  import type { Snippet } from 'svelte';
  import { onDestroy } from 'svelte';
  import {
    boundsForCadEntities,
    cadArcPoints,
    cadDashArray,
    cadScreenToDrawingPoint,
    cadStrokeWidth,
    cadViewportScale,
    formatCadNumber,
    nearestCadSnap,
    parseAsciiDxf,
    type Cad2DDrawing,
    type Cad2DEntity,
    type CadBounds,
    type CadPoint
  } from '$lib/cad2d';
  import {
    CAD_REVIEW_COLORS,
    CAD_REVIEW_WIDTHS,
    cadReviewAssetKey,
    createCadReviewShape,
    createCadReviewStroke,
    createCadReviewText,
    simplifyCadReviewPoints,
    type CadReviewElement,
    type CadReviewTool
  } from '$lib/cadReview';
  import { createCadReviewSession, type CadReviewSession, type CadReviewSyncState } from '$lib/cadReviewSync';
  import { hitTestElement } from '$lib/whiteboard/coords';
  import type { Point } from '$lib/whiteboard/elementTypes';

  let { src, fileName = 'Drawing.dxf', compact = false, height = 460, channelId = null, sourceIdentity = '', allowConvertedSource = false }:
    { src: string; fileName?: string; compact?: boolean; height?: number; channelId?: string | null; sourceIdentity?: string; allowConvertedSource?: boolean } = $props();

  const MAX_DXF_BYTES = 20 * 1024 * 1024;
  let drawing = $state<Cad2DDrawing | null>(null);
  let loading = $state(false);
  let error = $state('');
  let hiddenLayers = $state<Set<string>>(new Set());
  let zoom = $state(1);
  let panX = $state(0);
  let panY = $state(0);
  let dragging = $state(false);
  let dragStart = $state<{ x: number; y: number; panX: number; panY: number } | null>(null);
  let measureMode = $state(false);
  let measureA = $state<CadPoint | null>(null);
  let measureB = $state<CadPoint | null>(null);
  let cursorPoint = $state<CadPoint | null>(null);
  let svg = $state<SVGSVGElement>();
  let loadAbort: AbortController | null = null;
  let loadSequence = 0;

  let reviewMode = $state(false);
  let reviewTool = $state<CadReviewTool>('pen');
  let reviewColor = $state<string>(CAD_REVIEW_COLORS[1]);
  let reviewWidth = $state<number>(CAD_REVIEW_WIDTHS[1]);
  let reviewElements = $state<CadReviewElement[]>([]);
  let reviewDraft = $state<CadReviewElement | null>(null);
  let reviewStart = $state<Point | null>(null);
  let reviewPoints = $state<Point[]>([]);
  let reviewPointerId = $state<number | null>(null);
  let reviewSession: CadReviewSession | null = null;
  let reviewSync = $state<CadReviewSyncState>({ elements: [], status: 'local', boardId: null, error: null });
  let reviewUndo = $state<Array<{ kind: 'create'; elements: CadReviewElement[] } | { kind: 'delete'; elements: CadReviewElement[] }>>([]);
  let reviewRedo = $state<Array<{ kind: 'create'; elements: CadReviewElement[] } | { kind: 'delete'; elements: CadReviewElement[] }>>([]);
  let textPoint = $state<Point | null>(null);
  let textValue = $state('');
  const reviewSource = $derived(sourceIdentity || src);
  const reviewMarkerId = $derived(`cad-review-arrow-${cadReviewAssetKey(reviewSource, fileName)}`);

  const visibleEntities = $derived(drawing ? drawing.entities.filter((entity) => !hiddenLayers.has(entity.layer)) : []);
  const visibleBounds = $derived(drawing ? boundsForCadEntities(visibleEntities.length ? visibleEntities : drawing.entities) : null);
  const measurement = $derived(measureA && measureB ? Math.hypot(measureB.x - measureA.x, measureB.y - measureA.y) : null);
  const ignoredCount = $derived(drawing ? Object.values(drawing.ignoredEntityTypes).reduce((sum, count) => sum + count, 0) : 0);

  function padded(bounds: CadBounds): CadBounds {
    const width = Math.max(bounds.maxX - bounds.minX, 1e-9);
    const heightValue = Math.max(bounds.maxY - bounds.minY, 1e-9);
    const pad = Math.max(width, heightValue) * 0.06;
    return { minX: bounds.minX - pad, minY: bounds.minY - pad, maxX: bounds.maxX + pad, maxY: bounds.maxY + pad };
  }

  const viewBox = $derived.by(() => {
    const source = visibleBounds || { minX: -1, minY: -1, maxX: 1, maxY: 1 };
    const fit = padded(source);
    const baseW = Math.max(fit.maxX - fit.minX, 1e-6);
    const baseH = Math.max(fit.maxY - fit.minY, 1e-6);
    const width = baseW / Math.max(zoom, 0.05);
    const h = baseH / Math.max(zoom, 0.05);
    const centerX = (fit.minX + fit.maxX) / 2 + panX;
    const centerScreenY = -((fit.minY + fit.maxY) / 2) + panY;
    return { x: centerX - width / 2, y: centerScreenY - h / 2, width, height: h };
  });

  function resetView(): void { zoom = 1; panX = 0; panY = 0; }
  function clearMeasure(): void { measureA = null; measureB = null; }
  function toggleLayer(layer: string): void {
    const next = new Set(hiddenLayers);
    if (next.has(layer)) next.delete(layer); else next.add(layer);
    hiddenLayers = next;
    soloLayer = null;
    clearMeasure();
    resetView();
  }
  function showAllLayers(): void { hiddenLayers = new Set(); soloLayer = null; clearMeasure(); resetView(); }
  let soloLayer = $state<string | null>(null);
  function toggleSolo(layer: string): void {
    if (!drawing) return;
    if (soloLayer === layer) {
      soloLayer = null;
      hiddenLayers = new Set();
    } else {
      soloLayer = layer;
      hiddenLayers = new Set(drawing.layers.filter((name) => name !== layer));
    }
    clearMeasure();
    resetView();
  }
  const layerCounts = $derived.by(() => {
    const counts = new Map<string, number>();
    for (const entity of drawing?.entities ?? []) counts.set(entity.layer, (counts.get(entity.layer) ?? 0) + 1);
    return counts;
  });
  function cadEntityStyle(entity: Cad2DEntity): string | undefined {
    const parts: string[] = [];
    if (entity.color) parts.push(`stroke:${entity.color}`);
    const dash = cadDashArray(entity.linetype);
    if (dash) parts.push(`stroke-dasharray:${dash}`);
    if (entity.weight !== 0) parts.push(`stroke-width:${cadStrokeWidth(entity.weight)}`);
    return parts.length > 0 ? parts.join(';') : undefined;
  }
  function cadFillStyle(entity: Cad2DEntity): string | undefined {
    return entity.color ? `fill:${entity.color}` : undefined;
  }
  let collapsedSections = $state<Set<string>>(new Set());
  function toggleSection(section: string): void {
    const next = new Set(collapsedSections);
    if (next.has(section)) next.delete(section); else next.add(section);
    collapsedSections = next;
  }

  function pointFromEvent(event: PointerEvent | MouseEvent): CadPoint | null {
    if (!svg) return null;
    const rect = svg.getBoundingClientRect();
    return cadScreenToDrawingPoint(event.clientX - rect.left, event.clientY - rect.top, rect.width, rect.height, viewBox);
  }

  function beginPan(event: PointerEvent): void {
    dragging = true;
    dragStart = { x: event.clientX, y: event.clientY, panX, panY };
    svg?.setPointerCapture?.(event.pointerId);
  }

  function nextReviewZ(): number {
    return reviewElements.reduce((max, element) => Math.max(max, element.zIndex), 0) + 1;
  }

  function reviewStyle() { return { strokeColor: reviewColor, strokeWidth: reviewWidth }; }

  function commitReviewElement(element: CadReviewElement): void {
    reviewSession?.add(element);
    reviewUndo = [...reviewUndo.slice(-49), { kind: 'create', elements: [element] }];
    reviewRedo = [];
  }

  function eraseReviewAt(point: Point): void {
    const tolerance = Math.max(viewBox.width, viewBox.height) / 90;
    const target = [...reviewElements].sort((a, b) => b.zIndex - a.zIndex).find((element) => hitTestElement(element, point.x, point.y, tolerance));
    if (!target) return;
    reviewSession?.remove([target.id]);
    reviewUndo = [...reviewUndo.slice(-49), { kind: 'delete', elements: [target] }];
    reviewRedo = [];
  }

  function chooseReviewTool(tool: CadReviewTool): void {
    reviewTool = tool;
    reviewDraft = null;
    reviewStart = null;
    reviewPoints = [];
    reviewPointerId = null;
    if (tool !== 'text') { textPoint = null; textValue = ''; }
  }

  function setReviewMode(enabled: boolean): void {
    reviewMode = enabled;
    if (enabled) {
      measureMode = false;
      clearMeasure();
    }
    if (!enabled) {
      chooseReviewTool('pen');
      textPoint = null;
      textValue = '';
    }
  }

  function pointerDown(event: PointerEvent): void {
    if (event.button !== 0) return;
    if (reviewMode) {
      const point = pointFromEvent(event);
      if (!point) return;
      if (reviewTool === 'pan') { beginPan(event); return; }
      event.preventDefault();
      if (reviewTool === 'eraser') { eraseReviewAt(point); return; }
      if (reviewTool === 'text') { textPoint = point; textValue = ''; return; }
      reviewPointerId = event.pointerId;
      svg?.setPointerCapture?.(event.pointerId);
      reviewStart = point;
      if (reviewTool === 'pen') {
        reviewPoints = [{ x: point.x, y: point.y, pressure: event.pressure || 0.5 }];
        reviewDraft = createCadReviewStroke(reviewPoints, reviewStyle(), nextReviewZ());
      } else if (reviewTool === 'arrow' || reviewTool === 'rect' || reviewTool === 'ellipse') {
        reviewDraft = createCadReviewShape(reviewTool, point, point, reviewStyle(), nextReviewZ());
      }
      return;
    }
    if (measureMode) return;
    beginPan(event);
  }

  function pointerMove(event: PointerEvent): void {
    const point = pointFromEvent(event);
    cursorPoint = point;
    if (reviewMode && reviewPointerId === event.pointerId && reviewStart && point) {
      if (reviewTool === 'pen') {
        const last = reviewPoints[reviewPoints.length - 1];
        const minDistance = Math.max(viewBox.width, viewBox.height) / 900;
        if (!last || Math.hypot(point.x - last.x, point.y - last.y) >= minDistance) {
          reviewPoints = [...reviewPoints, { x: point.x, y: point.y, pressure: event.pressure || 0.5 }];
          reviewDraft = createCadReviewStroke(reviewPoints, reviewStyle(), nextReviewZ());
        }
      } else if (reviewTool === 'arrow' || reviewTool === 'rect' || reviewTool === 'ellipse') {
        let end = point;
        if (event.shiftKey) {
          const dx = point.x - reviewStart.x;
          const dy = point.y - reviewStart.y;
          const size = Math.max(Math.abs(dx), Math.abs(dy));
          end = { x: reviewStart.x + size * Math.sign(dx || 1), y: reviewStart.y + size * Math.sign(dy || 1) };
        }
        reviewDraft = createCadReviewShape(reviewTool, reviewStart, end, reviewStyle(), nextReviewZ());
      }
      return;
    }
    if (!dragging || !dragStart || !svg) return;
    const rect = svg.getBoundingClientRect();
    const scale = cadViewportScale(rect.width, rect.height, viewBox);
    if (scale == null) return;
    panX = dragStart.panX - (event.clientX - dragStart.x) / scale;
    panY = dragStart.panY - (event.clientY - dragStart.y) / scale;
  }

  function pointerUp(event: PointerEvent): void {
    if (reviewMode && reviewPointerId === event.pointerId) {
      if (reviewDraft) {
        if (reviewDraft.type === 'stroke') {
          const minDistance = Math.max(viewBox.width, viewBox.height) / 900;
          const points = simplifyCadReviewPoints(reviewPoints, minDistance);
          if (points.length > 0) commitReviewElement(createCadReviewStroke(points, reviewStyle(), reviewDraft.zIndex));
        } else {
          const minSize = Math.max(viewBox.width, viewBox.height) / 300;
          if (Math.abs(reviewDraft.width) >= minSize || Math.abs(reviewDraft.height) >= minSize) commitReviewElement(reviewDraft);
        }
      }
      reviewDraft = null;
      reviewStart = null;
      reviewPoints = [];
      reviewPointerId = null;
    }
    dragging = false;
    dragStart = null;
    if (svg?.hasPointerCapture?.(event.pointerId)) svg.releasePointerCapture(event.pointerId);
  }

  function wheel(event: WheelEvent): void {
    event.preventDefault();
    const before = pointFromEvent(event);
    const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;
    const nextZoom = Math.max(0.08, Math.min(80, zoom * factor));
    if (!before || nextZoom === zoom) { zoom = nextZoom; return; }
    const oldZoom = zoom;
    zoom = nextZoom;
    const after = pointFromEvent(event);
    if (after) {
      // Keep the model point under the cursor approximately stationary.
      panX += before.x - after.x;
      panY += -(before.y - after.y);
    }
    if (!Number.isFinite(panX) || !Number.isFinite(panY)) { zoom = oldZoom; resetView(); }
  }
  function measureClick(event: MouseEvent): void {
    if (!measureMode || !drawing || reviewMode) return;
    const raw = pointFromEvent(event);
    if (!raw) return;
    const tolerance = Math.max(viewBox.width, viewBox.height) / 45;
    const point = nearestCadSnap(visibleEntities, raw, tolerance) || raw;
    if (!measureA || measureB) { measureA = point; measureB = null; }
    else measureB = point;
  }

  function commitReviewText(): void {
    if (!textPoint || !textValue.trim()) { textPoint = null; textValue = ''; return; }
    const fontSize = Math.max(viewBox.width, viewBox.height) / 42;
    commitReviewElement(createCadReviewText(textPoint, textValue, fontSize, reviewStyle(), nextReviewZ()));
    textPoint = null;
    textValue = '';
  }

  function undoReview(): void {
    const action = reviewUndo[reviewUndo.length - 1];
    if (!action) return;
    reviewUndo = reviewUndo.slice(0, -1);
    if (action.kind === 'create') reviewSession?.remove(action.elements.map((element) => element.id));
    else for (const element of action.elements) reviewSession?.add(element);
    reviewRedo = [...reviewRedo, action];
  }

  function redoReview(): void {
    const action = reviewRedo[reviewRedo.length - 1];
    if (!action) return;
    reviewRedo = reviewRedo.slice(0, -1);
    if (action.kind === 'create') for (const element of action.elements) reviewSession?.add(element);
    else reviewSession?.remove(action.elements.map((element) => element.id));
    reviewUndo = [...reviewUndo, action];
  }

  function reviewStatusLabel(): string {
    if (reviewSync.status === 'shared') return $_('cad2d.review_shared');
    if (reviewSync.status === 'connecting') return $_('cad2d.review_connecting');
    if (reviewSync.status === 'offline') return $_('cad2d.review_offline');
    if (reviewSync.status === 'error') return $_('cad2d.review_sync_error');
    return $_('cad2d.review_local');
  }

  async function readLimited(response: Response, signal: AbortSignal): Promise<string> {
    const declared = Number(response.headers.get('content-length') || 0);
    if (declared > MAX_DXF_BYTES) throw new Error($_('cad2d.err_too_large'));
    if (!response.body) {
      const text = await response.text();
      if (new TextEncoder().encode(text).byteLength > MAX_DXF_BYTES) throw new Error($_('cad2d.err_too_large'));
      return text;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let total = 0;
    let text = '';
    try {
      while (true) {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_DXF_BYTES) throw new Error($_('cad2d.err_too_large'));
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
      return text;
    } finally {
      reader.releaseLock();
    }
  }

  $effect(() => {
    const source = src;
    const name = fileName;
    const sequence = ++loadSequence;
    loadAbort?.abort();
    const controller = new AbortController();
    loadAbort = controller;
    drawing = null; error = ''; loading = true; hiddenLayers = new Set(); soloLayer = null; clearMeasure(); resetView();
    void (async () => {
      try {
        if (!allowConvertedSource && !/\.dxf(?:$|[?#])/i.test(name) && !/\.dxf(?:$|[?#])/i.test(source)) throw new Error($_('cad2d.err_ascii_only'));
        const response = await fetchUpload(source, { signal: controller.signal });
        if (!response.ok) throw new Error($_('cad2d.err_load_status', { values: { status: response.status } }));
        const text = await readLimited(response, controller.signal);
        const parsed = parseAsciiDxf(text);
        if (sequence !== loadSequence || controller.signal.aborted) return;
        drawing = parsed;
        soloLayer = null;
        hiddenLayers = new Set(Object.entries(parsed.layerStyles).filter(([, style]) => style.off).map(([name]) => name));
      } catch (reason) {
        if (controller.signal.aborted || sequence !== loadSequence) return;
        error = reason instanceof Error ? reason.message : $_('cad2d.err_read');
      } finally {
        if (sequence === loadSequence && !controller.signal.aborted) loading = false;
      }
    })();
    return () => controller.abort();
  });

  $effect(() => {
    if (compact) return;
    const session = createCadReviewSession({ channelId, src: reviewSource, fileName });
    reviewSession = session;
    const unsubscribe = session.subscribe((state) => {
      reviewSync = state;
      reviewElements = state.elements;
    });
    return () => {
      unsubscribe();
      session.destroy();
      if (reviewSession === session) reviewSession = null;
    };
  });

  onDestroy(() => loadAbort?.abort());

  const REVIEW_TOOLS: Array<[CadReviewTool, string]> = [['pan', 'tool_hand'], ['pen', 'tool_pen'], ['arrow', 'tool_arrow'], ['rect', 'tool_box'], ['ellipse', 'tool_circle'], ['text', 'tool_text'], ['eraser', 'tool_erase']];
</script>

{#snippet section(id: string, title: string, content: Snippet, count?: number)}
  <section>
    <button type="button" class="w-disclosure" aria-expanded={!collapsedSections.has(id)} onclick={() => toggleSection(id)}><Icon name="chevRight" />{title}{#if count}<span class="w-count">{count}</span>{/if}</button>
    {#if !collapsedSections.has(id)}<div class="cad2d-section">{@render content()}</div>{/if}
  </section>
{/snippet}

{#snippet drawingFacts()}
  {#if drawing}
    <dl>
      <div><dt>{$_('cad2d.width')}</dt><dd>{formatCadNumber(drawing.bounds.maxX - drawing.bounds.minX)}</dd></div>
      <div><dt>{$_('cad2d.height')}</dt><dd>{formatCadNumber(drawing.bounds.maxY - drawing.bounds.minY)}</dd></div>
      <div><dt>{$_('cad2d.units')}</dt><dd>{drawing.unit === 'unknown' ? $_('cad2d.not_declared') : drawing.unit}</dd></div>
    </dl>
  {/if}
{/snippet}

{#snippet layerList()}
  {#each drawing?.layers ?? [] as layer (layer)}
    {@const hidden = hiddenLayers.has(layer)}
    <div class="cad2d-layer" class:cad2d-layer--off={hidden}>
      <span class="cad2d-chip" style:background={drawing?.layerStyles[layer]?.color} aria-hidden="true"></span>
      <span class="cad2d-layer__name" title={layer}>{layer}</span>
      <span class="w-count">{layerCounts.get(layer) ?? 0}</span>
      <button type="button" class="w-btn w-btn--sm w-btn--quiet" class:on={soloLayer === layer} aria-label={soloLayer === layer ? $_('cad2d.unisolate_layer', { values: { name: layer } }) : $_('cad2d.isolate_layer', { values: { name: layer } })} aria-pressed={soloLayer === layer} title={soloLayer === layer ? $_('cad2d.show_all_layers_btn') : $_('cad2d.isolate_layer_title')} onclick={() => toggleSolo(layer)}>{$_('cad2d.solo')}</button>
      <button type="button" class="w-ibtn w-ibtn--sm" aria-label={hidden ? $_('cad2d.show_layer', { values: { name: layer } }) : $_('cad2d.hide_layer', { values: { name: layer } })} onclick={() => toggleLayer(layer)}><Icon name={hidden ? 'eyeOff' : 'eye'} /></button>
    </div>
  {/each}
{/snippet}

{#snippet reviewNote()}
  <p>{$_('cad2d.review_info')} {channelId ? $_('cad2d.review_channel_members') : $_('cad2d.review_local_draft')}</p>
  {#if reviewSync.error}<p class="cad2d-sync--error">{reviewSync.error}</p>{/if}
{/snippet}

{#snippet coverageNote()}
  <p>{$_('cad2d.coverage_supported')}</p>
  {#if ignoredCount > 0}<p>{$_('cad2d.skipped', { values: { count: ignoredCount.toLocaleString() } })}</p>{/if}
{/snippet}

<div class:compact class="cad2d-shell" style={`--cad-height:${Math.max(compact ? 180 : 260, height)}px`}>
  <header class="cad2d-bar">
    <div class="cad2d-facts">
      {#if drawing}{$_('cad2d.entities_layers', { values: { entities: drawing.entities.length.toLocaleString(), layers: drawing.layers.length } })}{/if}
    </div>
    <div class="cad2d-actions" role="toolbar" aria-label={$_('cad2d.tools_label')}>
      {#if !compact && hiddenLayers.size > 0}<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={showAllLayers}>{$_('cad2d.show_all_layers_btn')}</button>{/if}
      <button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={resetView}>{$_('cad2d.fit')}</button>
      <button type="button" class="w-btn w-btn--sm w-btn--quiet" class:on={measureMode} aria-pressed={measureMode} onclick={() => { measureMode = !measureMode; setReviewMode(false); clearMeasure(); }}>{$_('cad2d.measure')}</button>
      {#if !compact}<button type="button" class="w-btn w-btn--sm w-btn--quiet" class:on={reviewMode} aria-pressed={reviewMode} onclick={() => setReviewMode(!reviewMode)}>{$_('cad2d.review_btn')}</button>{/if}
    </div>
  </header>

  {#if reviewMode && !compact}
    <div class="cad2d-bar cad2d-bar--review" role="toolbar" aria-label={$_('cad2d.review_tools_label')}>
      <Segmented
        mode="pressed"
        label={$_('cad2d.review_tools_label')}
        value={reviewTool}
        options={REVIEW_TOOLS.map(([value, key]) => ({ value, label: $_(`cad2d.${key}`) }))}
        onchange={chooseReviewTool}
      />
      <div class="cad2d-palette" role="group" aria-label={$_('cad2d.markup_color')}>
        {#each CAD_REVIEW_COLORS as color}
          <button type="button" aria-pressed={reviewColor === color} aria-label={$_('cad2d.markup_color_named', { values: { color } })} style:--swatch={color} onclick={() => (reviewColor = color)}></button>
        {/each}
      </div>
      <Segmented
        mode="pressed"
        label={$_('cad2d.markup_width')}
        value={reviewWidth}
        options={CAD_REVIEW_WIDTHS.map((width) => ({ value: width, label: String(width) }))}
        onchange={(width) => (reviewWidth = width)}
      />
      <span class="cad2d-steps">
        <button type="button" class="w-ibtn w-ibtn--sm" disabled={reviewUndo.length === 0} aria-label={$_('cad2d.undo')} title={$_('cad2d.undo')} onclick={undoReview}><Icon name="undo" /></button>
        <button type="button" class="w-ibtn w-ibtn--sm" disabled={reviewRedo.length === 0} aria-label={$_('cad2d.redo')} title={$_('cad2d.redo')} onclick={redoReview}><Icon name="redo" /></button>
      </span>
      <span class="cad2d-sync" class:cad2d-sync--error={reviewSync.status === 'error'} title={reviewSync.error || undefined}>{reviewStatusLabel()} · {$_('cad2d.marks_count', { values: { count: reviewElements.length } })}</span>
    </div>
  {/if}

  <div class="cad2d-main">
    <div class="cad2d-canvas-wrap">
      {#if loading}<PreviewState mode="busy" title={$_('cad2d.reading')} />
      {:else if error}<PreviewState mode="error" title={$_('cad2d.preview_unavailable')} detail={error} />
      {:else if drawing}
        <svg bind:this={svg} class:measure-mode={measureMode} class:review-mode={reviewMode} class:review-pan={reviewMode && reviewTool === 'pan'} viewBox={`${viewBox.x} ${viewBox.y} ${viewBox.width} ${viewBox.height}`}
          role="img" aria-label={$_('cad2d.drawing_label', { values: { name: fileName } })}
          onpointerdown={pointerDown} onpointermove={pointerMove} onpointerup={pointerUp} onpointercancel={pointerUp}
          onwheel={wheel} onclick={measureClick}>
          <defs>
            <marker id={reviewMarkerId} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse" markerUnits="strokeWidth">
              <path d="M 0 0 L 10 5 L 0 10 z" fill="context-stroke" />
            </marker>
          </defs>
          <rect x={viewBox.x} y={viewBox.y} width={viewBox.width} height={viewBox.height} class="cad-bg" />
          {#each visibleEntities as entity, index (`${entity.layer}-${entity.type}-${index}`)}
            {#if entity.type === 'LINE'}
              <line x1={entity.a.x} y1={-entity.a.y} x2={entity.b.x} y2={-entity.b.y} class="cad-entity" style={cadEntityStyle(entity)} />
            {:else if entity.type === 'LWPOLYLINE' || entity.type === 'POLYLINE'}
              <polyline points={`${entity.points.map((point) => `${point.x},${-point.y}`).join(' ')}${entity.closed ? ` ${entity.points[0].x},${-entity.points[0].y}` : ''}`} class="cad-entity" style={cadEntityStyle(entity)} />
            {:else if entity.type === 'CIRCLE'}
              <circle cx={entity.center.x} cy={-entity.center.y} r={entity.radius} class="cad-entity" style={cadEntityStyle(entity)} />
            {:else if entity.type === 'ARC'}
              {@const arc = cadArcPoints(entity)}
              <polyline points={arc.map((point) => `${point.x},${-point.y}`).join(' ')} class="cad-entity" style={cadEntityStyle(entity)} />
            {:else if entity.type === 'TEXT' || entity.type === 'MTEXT'}
              <text x={entity.point.x} y={-entity.point.y} font-size={entity.height} transform={`rotate(${-entity.rotationDeg} ${entity.point.x} ${-entity.point.y})`} class="cad-text" style={cadFillStyle(entity)}>{entity.text}</text>
            {:else if entity.type === 'POINT'}
              <circle cx={entity.point.x} cy={-entity.point.y} r={Math.max(viewBox.width, viewBox.height) / 500} class="cad-point" style={cadFillStyle(entity)} />
            {/if}
          {/each}

          {#each [...reviewElements, ...(reviewDraft ? [reviewDraft] : [])] as mark (mark.id)}
            {#if mark.type === 'stroke'}
              <polyline points={mark.points.map((point) => `${point.x},${-point.y}`).join(' ')} class="review-mark" stroke={mark.strokeColor} stroke-width={mark.strokeWidth} opacity={mark.opacity} />
            {:else if mark.type === 'arrow'}
              <line x1={mark.x} y1={-mark.y} x2={mark.x + mark.width} y2={-(mark.y + mark.height)} class="review-mark" stroke={mark.strokeColor} stroke-width={mark.strokeWidth} opacity={mark.opacity} marker-end={`url(#${reviewMarkerId})`} />
            {:else if mark.type === 'rect'}
              <rect x={mark.x} y={-(mark.y + mark.height)} width={mark.width} height={mark.height} class="review-mark" stroke={mark.strokeColor} stroke-width={mark.strokeWidth} opacity={mark.opacity} />
            {:else if mark.type === 'ellipse'}
              <ellipse cx={mark.x + mark.width / 2} cy={-(mark.y + mark.height / 2)} rx={mark.width / 2} ry={mark.height / 2} class="review-mark" stroke={mark.strokeColor} stroke-width={mark.strokeWidth} opacity={mark.opacity} />
            {:else if mark.type === 'text'}
              <text x={mark.x} y={-mark.y} font-size={mark.fontSize} class="review-text" fill={mark.fillColor || mark.strokeColor} opacity={mark.opacity}>{mark.text}</text>
            {/if}
          {/each}

          {#if measureA}<circle cx={measureA.x} cy={-measureA.y} r={Math.max(viewBox.width, viewBox.height) / 260} class="measure-point" />{/if}
          {#if measureA && measureB}
            <line x1={measureA.x} y1={-measureA.y} x2={measureB.x} y2={-measureB.y} class="measure-line" />
            <circle cx={measureB.x} cy={-measureB.y} r={Math.max(viewBox.width, viewBox.height) / 260} class="measure-point" />
          {/if}
        </svg>
        {#if textPoint}
          <form class="cad2d-note" onsubmit={(event) => { event.preventDefault(); commitReviewText(); }}>
            <label class="w-label" for="cad-review-text">{$_('cad2d.review_note')}</label>
            <!-- svelte-ignore a11y_autofocus (the note was just placed; writing it is the next step) -->
            <input id="cad-review-text" class="w-field" bind:value={textValue} maxlength="2000" placeholder={$_('cad2d.callout_placeholder')} autofocus />
            <div>
              <button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={() => { textPoint = null; textValue = ''; }}>{$_('cad2d.cancel')}</button>
              <button type="submit" class="w-btn w-btn--sm w-btn--primary" disabled={!textValue.trim()}>{$_('cad2d.place')}</button>
            </div>
          </form>
        {/if}
        <div class="cad2d-readout">
          <span>{drawing.unit === 'unknown' ? $_('cad2d.units_not_declared') : $_('cad2d.units_value', { values: { unit: drawing.unit } })}</span>
          {#if cursorPoint && !compact}<span>X {formatCadNumber(cursorPoint.x)} · Y {formatCadNumber(cursorPoint.y)}</span>{/if}
          {#if measurement != null}<strong>{formatCadNumber(measurement)} {drawing.unit === 'unknown' ? $_('cad2d.drawing_units') : drawing.unit}</strong>{/if}
        </div>
      {/if}
    </div>

    {#if drawing && !compact}
      <aside class="cad2d-inspector" aria-label={$_('cad2d.inspector_label')}>
        {@render section('drawing', $_('cad2d.section_drawing'), drawingFacts)}
        {@render section('layers', $_('cad2d.section_layers'), layerList, drawing.layers.length)}
        {@render section('review', $_('cad2d.section_review'), reviewNote)}
        {@render section('coverage', $_('cad2d.section_coverage'), coverageNote)}
      </aside>
    {/if}
  </div>
</div>

<style>
  .cad2d-shell {
    /* The sheet is the file's room, not app chrome: drawing colours are made for a dark model space
       (colour 7 is white), so it stays dark in every theme. */
    --sheet: #101316;
    --sheet-ink: #dfe3e1;
    display: flex;
    flex: 1;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    height: 100%;
    background: var(--w-bg);
    color: var(--w-text);
    container-type: inline-size;
  }
  .cad2d-shell.compact {
    flex: none;
    height: var(--cad-height);
    min-height: 180px;
  }
  .cad2d-bar {
    display: flex;
    flex: none;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 6px 16px;
    padding: 8px 16px;
    border-bottom: var(--w-bw) solid var(--w-line);
  }
  .compact .cad2d-bar {
    padding: 6px 8px 6px 12px;
  }
  .cad2d-facts,
  .cad2d-sync {
    flex: none;
    color: var(--w-faint);
    font: var(--w-t-mono);
    font-variant-numeric: tabular-nums;
  }
  .cad2d-actions,
  .cad2d-steps {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
  }
  .on {
    background: var(--w-raise);
    color: var(--w-text);
  }
  .cad2d-bar--review {
    justify-content: flex-start;
  }
  .cad2d-palette {
    display: flex;
    gap: 4px;
  }
  .cad2d-palette button {
    width: 24px;
    height: 24px;
    padding: 0;
    border: 4px solid var(--w-bg);
    border-radius: 50%;
    background: var(--swatch);
    cursor: pointer;
    box-shadow: 0 0 0 var(--w-bw) var(--w-line);
  }
  .cad2d-palette button[aria-pressed='true'] {
    box-shadow: 0 0 0 2px var(--w-sig);
  }
  .cad2d-sync {
    margin-inline-start: auto;
  }
  .cad2d-sync--error,
  .cad2d-section p.cad2d-sync--error {
    color: var(--w-danger);
  }
  .cad2d-main {
    display: grid;
    flex: 1;
    grid-template-columns: minmax(0, 1fr) 260px;
    min-height: 0;
  }
  .compact .cad2d-main {
    grid-template-columns: minmax(0, 1fr);
  }
  .cad2d-canvas-wrap {
    position: relative;
    display: grid;
    overflow: hidden;
    min-height: 0;
    background: var(--sheet);
  }
  .cad2d-canvas-wrap > svg {
    display: block;
    width: 100%;
    height: 100%;
    touch-action: none;
    cursor: grab;
  }
  .cad2d-canvas-wrap > svg:active {
    cursor: grabbing;
  }
  .cad2d-canvas-wrap > svg:is(.measure-mode, .review-mode):not(.review-pan) {
    cursor: crosshair;
  }
  .cad-bg {
    fill: var(--sheet);
  }
  .cad-entity {
    fill: none;
    stroke: var(--sheet-ink);
    stroke-width: 1.15;
    stroke-linecap: round;
    stroke-linejoin: round;
    vector-effect: non-scaling-stroke;
  }
  .cad-point,
  .cad-text {
    fill: var(--sheet-ink);
    stroke: none;
  }
  .cad-text {
    font-family: var(--w-mono);
    user-select: none;
  }
  .review-mark {
    fill: none;
    stroke-linecap: round;
    stroke-linejoin: round;
    vector-effect: non-scaling-stroke;
    pointer-events: none;
  }
  .review-text {
    font-family: var(--w-sans);
    font-weight: 600;
    paint-order: stroke;
    stroke: var(--sheet);
    stroke-width: 0.08em;
    pointer-events: none;
  }
  .measure-line {
    stroke: var(--w-accent);
    stroke-width: 1.5;
    stroke-dasharray: 5 4;
    vector-effect: non-scaling-stroke;
  }
  .measure-point {
    fill: var(--w-accent);
    stroke: var(--sheet);
    stroke-width: 1;
    vector-effect: non-scaling-stroke;
  }
  .cad2d-note {
    position: absolute;
    z-index: 5;
    top: 12px;
    right: 12px;
    display: grid;
    gap: 8px;
    box-sizing: border-box;
    width: min(320px, calc(100% - 24px));
    padding: 12px;
    border: var(--w-bw) solid var(--w-line-strong);
    border-radius: var(--radius-md);
    background: var(--w-bg);
    box-shadow: var(--w-shadow);
  }
  .cad2d-note div {
    display: flex;
    justify-content: flex-end;
    gap: 4px;
  }
  .cad2d-readout {
    position: absolute;
    bottom: 12px;
    left: 12px;
    display: flex;
    flex-wrap: wrap;
    gap: 2px 12px;
    max-width: calc(100% - 24px);
    padding: 4px 8px;
    border: var(--w-bw) solid var(--w-line);
    border-radius: var(--radius-sm);
    background: var(--w-bg2);
    color: var(--w-mute);
    font: var(--w-t-mono);
    font-variant-numeric: tabular-nums;
    pointer-events: none;
  }
  .cad2d-readout strong {
    color: var(--w-text);
    font-weight: 500;
  }
  .cad2d-inspector {
    overflow: auto;
    min-width: 0;
    border-inline-start: var(--w-bw) solid var(--w-line);
  }
  .cad2d-inspector section {
    padding: 0 16px;
    border-bottom: var(--w-bw) solid var(--w-line);
  }
  .cad2d-section {
    padding-bottom: 14px;
  }
  .cad2d-section p {
    margin: 0;
    color: var(--w-mute);
    font: var(--w-t-caption);
  }
  .cad2d-section p + p {
    margin-top: 8px;
  }
  dl {
    display: grid;
    gap: 6px;
    margin: 0;
  }
  dl div {
    display: flex;
    justify-content: space-between;
    gap: 12px;
  }
  dt {
    color: var(--w-mute);
    font: var(--w-t-caption);
  }
  dd {
    margin: 0;
    font: var(--w-t-mono);
    font-variant-numeric: tabular-nums;
  }
  .cad2d-layer {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    height: 32px;
    font: var(--w-t-small);
  }
  .cad2d-layer--off .cad2d-layer__name {
    color: var(--w-faint);
  }
  .cad2d-chip {
    flex: none;
    width: 10px;
    height: 10px;
    border-radius: 2px;
    background: var(--w-mute);
    box-shadow: 0 0 0 var(--w-bw) var(--w-line-strong);
  }
  .cad2d-layer__name {
    overflow: hidden;
    flex: 1;
    min-width: 0;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cad2d-layer .w-btn {
    padding: 0 6px;
  }
  .cad2d-layer .w-ibtn {
    margin-inline-end: -6px;
  }
  @container (max-width: 700px) {
    .cad2d-shell:not(.compact) .cad2d-main {
      grid-template-rows: minmax(260px, 1fr) auto;
      grid-template-columns: minmax(0, 1fr);
      overflow: auto;
    }
    .cad2d-inspector {
      overflow: visible;
      border-inline-start: 0;
      border-top: var(--w-bw) solid var(--w-line);
    }
    .cad2d-sync {
      width: 100%;
      margin-inline-start: 0;
    }
  }
</style>
