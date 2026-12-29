<script lang="ts">
	import { _ } from '$lib/i18n';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import LoadLine from '$lib/components/ui/LoadLine.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
  import type { Snippet } from 'svelte';
  import type { ModelView } from './modelInspector';
  type ViewMode = 'textured' | 'normal' | 'wireframe-lines';
  let {
    viewMode, hideUi, loadingViewer, hasStarted, fileName, error, fullBleed, height = 320,
    host = $bindable<HTMLDivElement>(), isFullscreen = false, inspectorOpen = false, settingsOpen = false,
    ready = false, fullscreenError = '', measurementLabel = '',
    onStartViewer, onViewModeChange, onToggleHideUi, onToggleFullscreen, onToggleInspector,
    onToggleSettings, onFitView, onViewPreset, onRetry, onStopPreview,
    canvasContent, transport, settingsMenu, inspectorContent, notes
  }: {
    viewMode: ViewMode; hideUi: boolean; loadingViewer: boolean; hasStarted: boolean;
    fileName: string; error: string | null; fullBleed: boolean; height?: number; host?: HTMLDivElement;
    isFullscreen?: boolean; inspectorOpen?: boolean; settingsOpen?: boolean; ready?: boolean;
    fullscreenError?: string; measurementLabel?: string;
    onStartViewer: () => void; onViewModeChange: (mode: ViewMode) => void;
    onToggleHideUi: () => void; onToggleFullscreen?: () => void; onToggleInspector: () => void;
    onToggleSettings: () => void; onFitView: () => void; onViewPreset: (view: ModelView) => void;
    onRetry?: () => void; onStopPreview?: () => void;
    canvasContent: Snippet; transport?: Snippet; settingsMenu?: Snippet; inspectorContent?: Snippet; notes?: Snippet;
  } = $props();
  const viewOptions: Array<[ViewMode, string]> = [['textured', $_('model_viewer.shaded')], ['normal', $_('model_viewer.normals')], ['wireframe-lines', $_('model_viewer.wireframe')]];
</script>

<div class="model-viewer mv-shell" class:full-bleed={fullBleed} class:mv-focus={hideUi}
  style:--mv-height={`${Math.max(180, height)}px`} bind:this={host}>
  {#if !hideUi}
    {#if hasStarted && !error}
      <div class="mv-toolbar">
        <Segmented mode="pressed" label={$_('model_viewer.appearance_label')} value={viewMode} disabled={!ready}
          options={viewOptions.map(([value, label]) => ({ value, label }))} onchange={onViewModeChange} />
        <div class="mv-tool-group" role="group" aria-label={$_('model_viewer.view_controls')}>
          <button type="button" class="w-btn w-btn--sm w-btn--quiet" disabled={!ready} onclick={onFitView} title={$_('model_viewer.frame_title')}>{$_('model_viewer.fit_view')}</button>
          <button type="button" class="w-btn w-btn--sm w-btn--quiet" disabled={!ready} aria-expanded={inspectorOpen} onclick={onToggleInspector}>{$_('model_viewer.inspect')}</button>
          <button type="button" class="w-btn w-btn--sm w-btn--quiet" disabled={!ready} aria-expanded={settingsOpen} onclick={onToggleSettings}>{$_('model_viewer.display')}</button>
          <button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={onToggleHideUi}>{$_('model_viewer.focus')}</button>
          {#if onToggleFullscreen}
            <button type="button" class="w-ibtn w-ibtn--sm" onclick={onToggleFullscreen}
              aria-label={isFullscreen ? $_('model_viewer.exit_fullscreen') : $_('model_viewer.enter_fullscreen')} title={isFullscreen ? $_('model_viewer.exit_fullscreen') : $_('model_viewer.fullscreen')}><Icon name={isFullscreen ? 'collapse' : 'expand'} /></button>
          {/if}
        </div>
      </div>
    {/if}
  {/if}

  <div class="mv-body" class:mv-with-panel={!hideUi && ready && (inspectorOpen || settingsOpen)}>
    <div class="mv-stage" aria-busy={loadingViewer}>
      {@render canvasContent()}
      {#if error}
        <div class="mv-state">
          <Notice title={$_('model_viewer.preview_unavailable')} text={`${error} ${$_('model_viewer.unchanged')}`} onretry={onRetry} retryLabel={$_('model_viewer.try_again')} />
        </div>
      {:else if !hasStarted}
        <div class="mv-state">
          <button type="button" class="w-btn" onclick={onStartViewer}>{$_('model_viewer.load_preview')}</button>
          <p>{$_('model_viewer.inspect_desc')}</p>
          <span class="mv-formats">GLB · glTF · OBJ · STL</span>
        </div>
      {:else if loadingViewer}
        <div class="mv-state" role="status">
          <strong>{$_('model_viewer.opening')}</strong>
          <p>{$_('model_viewer.preparing')}</p>
          <LoadLine active label={$_('model_viewer.opening')} />
          {#if onStopPreview}<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={onStopPreview}>{$_('model_viewer.stop_preview')}</button>{/if}
        </div>
      {/if}
      {#if hideUi}
        <button type="button" class="w-btn w-btn--sm mv-focus-return" onclick={onToggleHideUi}>{$_('model_viewer.show_controls')}</button>
      {/if}
      {#if ready && !hideUi}
        <div class="mv-view-presets" role="group" aria-label={$_('model_viewer.camera_views')}>
          <button type="button" class="w-btn w-btn--sm" onclick={() => onViewPreset('iso')} title={$_('model_viewer.iso_title')}>{$_('model_viewer.iso')}</button>
          <button type="button" class="w-btn w-btn--sm" onclick={() => onViewPreset('front')} title={$_('model_viewer.front_title')}>{$_('model_viewer.front')}</button>
          <button type="button" class="w-btn w-btn--sm" onclick={() => onViewPreset('right')} title={$_('model_viewer.right_title')}>{$_('model_viewer.right')}</button>
          <button type="button" class="w-btn w-btn--sm" onclick={() => onViewPreset('top')} title={$_('model_viewer.top_title')}>{$_('model_viewer.top')}</button>
        </div>
      {/if}
      {#if measurementLabel && ready && !hideUi}<div class="mv-measure-overlay" role="status">{measurementLabel}</div>{/if}
    </div>
    {#if !hideUi && ready && inspectorOpen && inspectorContent}
      <aside class="mv-inspector" aria-label={$_('model_viewer.mesh_inspector')}>{@render inspectorContent()}</aside>
    {:else if !hideUi && ready && settingsOpen && settingsMenu}
      <aside class="mv-inspector" aria-label={$_('model_viewer.display_settings')}>{@render settingsMenu()}</aside>
    {/if}
  </div>
  {#if !hideUi}
    {#if ready}{@render transport?.()}{/if}
    <footer class="mv-footer">
      <span class="mv-status"><span class="mv-status-dot" class:mv-status-ready={ready}></span>{error ? $_('model_viewer.not_loaded') : loadingViewer ? $_('model_viewer.loading') : ready ? $_('model_viewer.mesh_preview') : $_('model_viewer.ready_open')}</span>
      <span class="mv-navigation-hint">{$_('model_viewer.nav_hint')}</span>
      <span>{$_('model_viewer.source_unchanged')}</span>
    </footer>
    {#if fullscreenError}<p class="mv-feedback" role="status">{fullscreenError}</p>{/if}
    {#if notes}{@render notes()}{/if}
  {/if}
</div>
