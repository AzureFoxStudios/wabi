<script lang="ts">
	import { localFileUrl, revokeLocalFileUrl } from '$lib/fileLinks/localFiles';
	import { fetchUpload } from '$lib/fileLinks/fetchSigned';
	import { _ } from '$lib/i18n';
	import PreviewState from './PreviewState.svelte';
  import { onDestroy } from 'svelte';
  import Cad2DViewer from './Cad2DViewer.svelte';
  import { cadReviewAssetKey } from '$lib/cadReview';
  import { inspectCadDocumentViews, type CadDocumentViews } from '$lib/cadDocumentViews';

  let {
    src,
    fileName = 'Drawing.dxf',
    compact = false,
    height = 460,
    channelId = null,
    sourceIdentity = ''
  }: {
    src: string;
    fileName?: string;
    compact?: boolean;
    height?: number;
    channelId?: string | null;
    sourceIdentity?: string;
  } = $props();

  const MAX_DXF_BYTES = 20 * 1024 * 1024;
  let viewSet = $state<CadDocumentViews | null>(null);
  let activeId = $state('');
  let loading = $state(false);
  let error = $state('');
  let previewSrc = $state('');
  let loadAbort: AbortController | null = null;
  let loadSequence = 0;

  const activeView = $derived(viewSet?.views.find((view) => view.id === activeId) ?? viewSet?.views[0] ?? null);
  const hasViewBar = $derived(Boolean(viewSet && (viewSet.views.length > 1 || viewSet.hasSpatialModel)));
  const hasRepresentationNote = $derived(Boolean(activeView?.kind === 'model' && activeView.hasSpatialEntities));
  const contentHeight = $derived(compact
    ? Math.max(180, height - (hasViewBar ? 42 : 0) - (hasRepresentationNote ? 34 : 0))
    : height);
  const reviewIdentity = $derived.by(() => {
    if (!activeView) return sourceIdentity || src;
    const base = sourceIdentity || src;
    const asset = cadReviewAssetKey(base, fileName);
    // Use an opaque custom URL form so cadReviewAssetKey keeps both the source
    // asset token and the selected Model/Layout id when normalizing identity.
    return `cad-view:${asset}:${encodeURIComponent(activeView.id)}`;
  });

  async function readLimited(response: Response, signal: AbortSignal): Promise<string> {
    const declared = Number(response.headers.get('content-length') || 0);
    if (declared > MAX_DXF_BYTES) throw new Error($_('cdv.too_large'));
    if (!response.body) {
      const text = await response.text();
      if (new TextEncoder().encode(text).byteLength > MAX_DXF_BYTES) throw new Error($_('cdv.too_large'));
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
        if (total > MAX_DXF_BYTES) throw new Error($_('cdv.too_large'));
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
    const sequence = ++loadSequence;
    loadAbort?.abort();
    const controller = new AbortController();
    loadAbort = controller;
    loading = true;
    error = '';
    viewSet = null;
    activeId = '';

    void (async () => {
      try {
        const response = await fetchUpload(source, { signal: controller.signal });
        if (!response.ok) throw new Error($_('cdv.load_status', { values: { status: response.status } }));
        const text = await readLimited(response, controller.signal);
        const inspected = inspectCadDocumentViews(text);
        if (sequence !== loadSequence || controller.signal.aborted) return;
        viewSet = inspected;
        activeId = inspected.views.find((view) => view.kind === 'model')?.id ?? inspected.views[0]?.id ?? '';
      } catch (reason) {
        if (controller.signal.aborted || sequence !== loadSequence) return;
        error = reason instanceof Error ? reason.message : $_('cdv.inspect_failed');
      } finally {
        if (sequence === loadSequence && !controller.signal.aborted) loading = false;
      }
    })();

    return () => controller.abort();
  });

  $effect(() => {
    const text = activeView?.text;
    if (!text) {
      previewSrc = '';
      return;
    }
    const url = localFileUrl(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    previewSrc = url;
    return () => revokeLocalFileUrl(url);
  });

  onDestroy(() => loadAbort?.abort());
</script>

<div class="cad-document" class:compact>
  {#if loading}
    <PreviewState mode="busy" title={$_('cdv.inspecting')} />
  {:else if error}
    <PreviewState mode="error" title={$_('cdv.unavailable')} detail={error} />
  {:else if viewSet && activeView}
    {#if hasViewBar}
      <div class="views">
        <div class="views__tabs" role="tablist" aria-label={$_('cdv.layouts_aria')}>
          {#each viewSet.views as view (view.id)}
            <button
              type="button"
              role="tab"
              aria-selected={activeView.id === view.id}
              onclick={() => (activeId = view.id)}
              title={view.kind === 'model' && view.hasSpatialEntities ? $_('cdv.spatial_content', { values: { name: view.name } }) : view.name}
            >
              {view.name}
              {#if view.kind === 'model' && view.hasSpatialEntities}<span class="views__kind">{viewSet.modelDimensionality === 'mixed' ? '2D + 3D' : '3D'}</span>
              {:else if view.kind === 'layout'}<span class="views__kind">{$_('cdv.sheet')}</span>{/if}
            </button>
          {/each}
        </div>
      </div>
    {/if}

    {#if hasRepresentationNote}
      <div class="solid-note">
        <strong>{viewSet.modelDimensionality === 'mixed' ? $_('cdv.mixed_title') : $_('cdv.spatial_title')}</strong>
        {#if !compact}<span>{activeView.previewable2d ? $_('cdv.projection_note') : $_('cdv.no_projection')}</span>{/if}
        <span class="solid-note__types">{activeView.spatialEntityTypes.join(' · ')}</span>
      </div>
    {/if}

    {#if activeView.previewable2d && previewSrc}
      <Cad2DViewer
        src={previewSrc}
        fileName={viewSet.views.length > 1 ? `${fileName} · ${activeView.name}` : fileName}
        {compact}
        height={contentHeight}
        {channelId}
        sourceIdentity={reviewIdentity}
        allowConvertedSource
      />
    {:else if activeView.hasSpatialEntities}
      <PreviewState mode="note" title={$_('cdv.solid_title')} detail={$_('cdv.solid_desc')} />
    {:else}
      <PreviewState mode="note" title={$_('cdv.no_entities', { values: { name: activeView.name } })} detail={$_('cdv.no_entities_desc')} />
    {/if}
  {/if}
</div>

<style>
  .cad-document {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    color: var(--w-text);
  }
  .views {
    flex: none;
    border-bottom: var(--w-bw) solid var(--w-line);
    background: var(--w-bg);
  }
  .views__tabs {
    display: flex;
    gap: 20px;
    overflow-x: auto;
    padding: 0 16px;
    scrollbar-width: none;
  }
  .views button {
    display: flex;
    flex: none;
    align-items: baseline;
    gap: 6px;
    height: 40px;
    padding: 0;
    border: 0;
    box-shadow: none;
    background: transparent;
    color: var(--w-mute);
    font: var(--w-t-label-sm);
    line-height: 40px;
    cursor: pointer;
  }
  .views button:hover {
    color: var(--w-text);
  }
  .views button[aria-selected='true'] {
    box-shadow: inset 0 -2px var(--w-sig);
    color: var(--w-text);
  }
  .views__kind {
    color: var(--w-faint);
    font: var(--w-t-micro);
  }
  .solid-note {
    display: flex;
    flex: none;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 2px 12px;
    padding: 8px 16px;
    border-bottom: var(--w-bw) solid var(--w-line);
    color: var(--w-mute);
    font: var(--w-t-caption);
  }
  .solid-note strong {
    color: var(--w-text);
    font: var(--w-t-label-sm);
  }
  .solid-note__types {
    overflow: hidden;
    margin-inline-start: auto;
    max-width: 40%;
    color: var(--w-faint);
    font: var(--w-t-micro);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .compact .views__tabs,
  .compact .solid-note {
    padding-inline: 12px;
  }
</style>
