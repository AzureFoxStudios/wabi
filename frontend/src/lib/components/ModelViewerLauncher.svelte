<script lang="ts">
	import { _ } from '$lib/i18n';
	import Notice from '$lib/components/ui/Notice.svelte';
	import PreviewState from '$lib/components/cad/PreviewState.svelte';
  import { onMount, type Component } from 'svelte';
  import { get } from 'svelte/store';
  import { currentChannel } from '$lib/channelStore';
  import { isDesktopTauri } from '$lib/tauri-platform';
  import { openNativeModelViewer } from '$lib/tauri-model-viewer';
  import { hasAddonCapability } from '$lib/addonInventory';
  import { loadAddon } from '$lib/addons/loader';
  import CadDocument2DViewer from '$lib/components/cad/CadDocument2DViewer.svelte';
  import DwgCadViewer from '$lib/components/cad/DwgCadViewer.svelte';
  import OcctCadViewer from '$lib/components/plugins/OcctCadViewer.svelte';
  import ThreeMFViewer from '$lib/components/plugins/ThreeMFViewer.svelte';
  import EmbedNotice from '$lib/components/EmbedNotice.svelte';
  import { embedsBlocked } from '$lib/desktopEmbeds';
  import { getServerUrl } from '$lib/serverUrl';
  import ModelOpenMenu from '$lib/components/ModelOpenMenu.svelte';
  import { openModelAssetAt } from '$lib/modelOpenActions';
  import {
    missingModelSupport,
    modelExtension,
    modelFamily,
    modelPreviewKind,
    modelWorkspaceLabel,
    safeModelSource,
    type ModelAsset
  } from '$lib/modelAttachmentPolicy';

  let {
    src, fileName = $_('messages.media.model_fallback_name'), height = 320, fullBleed = false, lazyLoad = true, hideUi = $bindable(false)
  }: {
    src: string; fileName?: string; height?: number; fullBleed?: boolean; lazyLoad?: boolean; hideUi?: boolean;
  } = $props();

  const isTauriBuild = __WABI_IS_TAURI__;
  const desktop = isDesktopTauri();
  // Capture the channel that owned this launcher. A CAD review must not jump
  // boards merely because the user later changes the active chat channel.
  const reviewChannelId = get(currentChannel) || null;
  let ThreeViewer = $state.raw<Component<any> | null>(null);
  let resolvingThree = $state(true);
  let launchError = $state('');
  let launching = $state(false);
  let nativeError = $state('');
  let previewAttempt = $state(0);
  let cadPreviewActive = $state(false);
  let openMenu = $state<any>();

  // "Hide preview" collapses the viewer to just the file, and the choice is remembered per file on this device.
  const hiddenKey = (source: string) => `wabi:model-preview-hidden:${source}`;
  let previewHidden = $state(false);
  $effect(() => {
    const source = src;
    try { previewHidden = localStorage.getItem(hiddenKey(source)) === '1'; } catch { previewHidden = false; }
  });
  function setPreviewHidden(next: boolean): void {
    previewHidden = next;
    try { if (next) localStorage.setItem(hiddenKey(src), '1'); else localStorage.removeItem(hiddenKey(src)); } catch { /* remembered for this session only */ }
  }

  const selectionKey = $derived(`${src}\u0000${fileName}`);
  const previewKind = $derived(modelPreviewKind(fileName));
  const supportMessage = $derived(missingModelSupport(fileName));
  const safeSrc = $derived(safeModelSource(src));
  const family = $derived(modelFamily(fileName));
  const ext = $derived(modelExtension(fileName));
  const asset = $derived<ModelAsset>({ src, fileName, source: 'chat' });

  $effect(() => {
    // The same dock can display a new asset without remounting this launcher.
    void selectionKey;
    nativeError = '';
    launching = false;
    cadPreviewActive = !lazyLoad;
  });

  onMount(() => {
    let gone = false;
    async function resolve(): Promise<void> {
      // CAD formats use dedicated adapters and unsupported CAD/MMD stays as an
      // honest compatibility card; none of those paths need ModelViewer3D here.
      if (previewKind !== 'mesh-3d') {
        resolvingThree = false;
        return;
      }
      try {
        if (isTauriBuild) {
          // Preserve the native-first desktop boundary. Never remote-import a server URL.
          if (await hasAddonCapability('model-viewer')) {
            const instance = await loadAddon('model-viewer');
            const module = instance?.frontendModule;
            if (!gone && module?.default) ThreeViewer = module.default as Component<any>;
          }
        } else {
          const module = await import('$lib/components/plugins/ModelViewer3D.svelte');
          if (!gone) ThreeViewer = module.default as Component<any>;
        }
      } catch {
        if (!gone) launchError = $_('model_launcher.viewer_load_failed');
      } finally {
        if (!gone) resolvingThree = false;
      }
    }
    void resolve();
    return () => { gone = true; };
  });

  async function launchNative(): Promise<void> {
    if (launching || previewKind !== 'mesh-3d') return;
    const key = selectionKey;
    launching = true;
    nativeError = '';
    try {
      const opened = await openNativeModelViewer(src, fileName);
      if (key === selectionKey && !opened) nativeError = $_('model_launcher.native_open_failed');
    } catch {
      if (key === selectionKey) nativeError = $_('model_launcher.native_did_not_open');
    } finally {
      if (key === selectionKey) launching = false;
    }
  }

  function openWorkspace(): void {
    if (!safeSrc) return;
    try { openModelAssetAt(asset, { kind: 'workspace' }); }
    catch (error) { launchError = error instanceof Error ? error.message : $_('model_launcher.workspace_failed'); }
  }

  function handleContextMenu(event: MouseEvent): void {
    if (fullBleed || !safeSrc) return;
    const target = event.target as HTMLElement | null;
    // Right-drag on the actual 3D canvas must remain camera pan, not file actions.
    if (target?.closest('canvas')) return;
    openMenu?.open(event);
  }
</script>

<div class="model-launcher" class:full-bleed={fullBleed} oncontextmenu={handleContextMenu}>
  {#if !fullBleed && safeSrc}
    <!-- Left-aligned on purpose: the message's hover actions float at the top right and used to cover these. -->
    <div class="model-bar">
      <span class="model-bar__name" title={fileName}><b>{ext.toUpperCase() || 'MODEL'}</b>{fileName}</span>
      <span class="model-bar__acts">
        <button class="w-btn w-btn--sm" type="button" onclick={openWorkspace}>{modelWorkspaceLabel(fileName)}</button>
        <button class="w-btn w-btn--sm w-btn--quiet" type="button" aria-expanded={!previewHidden} onclick={() => setPreviewHidden(!previewHidden)}>{previewHidden ? $_('model_launcher.show_preview') : $_('messages.zip_preview.preview.hide')}</button>
        <ModelOpenMenu bind:this={openMenu} {asset} showSourceLink />
      </span>
    </div>
  {/if}

  {#if !safeSrc}
    <Notice title={$_('model_viewer.preview_unavailable')} text={$_('model_launcher.no_safe_source')} />
  {:else if previewHidden && !fullBleed}
    <!-- preview closed: the toolbar above is the whole attachment -->
  {:else if supportMessage}
    <div class="model-card">
      <strong title={fileName}>{fileName}</strong>
      <p>{supportMessage}</p>
    </div>
  {:else if previewKind === 'cad-2d'}
    {#if ext === 'dwg'}
      <DwgCadViewer {src} {fileName} {height} {fullBleed} {lazyLoad} channelId={reviewChannelId} />
    {:else if cadPreviewActive}
      <CadDocument2DViewer {src} {fileName} {height} compact={!fullBleed} channelId={reviewChannelId} />
    {:else}
      <PreviewState mode="start" title={$_('model_launcher.activate_cad')} detail={$_('model_launcher.cad_layouts', { values: { name: fileName } })} onstart={() => (cadPreviewActive = true)} />
    {/if}
  {:else if previewKind === 'cad-3d' && embedsBlocked()}
    <!-- Their engine is a program of another site, which the desktop app's rules keep out. -->
    <EmbedNotice name={ext.toUpperCase()} href={getServerUrl()} file={safeSrc} {fileName} />
  {:else if previewKind === 'cad-3d'}
    {#if ext === '3mf'}
      <ThreeMFViewer {src} {fileName} {height} {fullBleed} {lazyLoad} bind:hideUi />
    {:else}
      <OcctCadViewer {src} {fileName} {height} {fullBleed} {lazyLoad} bind:hideUi />
    {/if}
  {:else}
    {#if desktop}
      <div class="model-card model-card--native">
        <div><strong title={fileName}>{fileName}</strong><p>{$_('model_launcher.desktop_viewer_desc')}</p></div>
        <button class="w-btn" type="button" onclick={launchNative} disabled={launching}>{launching ? $_('lore_viewer.opening') : $_('model_launcher.open_native')}</button>
        {#if nativeError}<Notice title={nativeError} />{/if}
      </div>
    {/if}

    {#if !resolvingThree && ThreeViewer}
      {#key `${selectionKey}\u0000${previewAttempt}`}
        <ThreeViewer {src} {fileName} {height} {fullBleed} {lazyLoad} bind:hideUi onRetry={() => { previewAttempt += 1; }} />
      {/key}
    {:else if !desktop && resolvingThree}
      <PreviewState mode="busy" title={$_('model_launcher.opening_viewer')} />
    {:else if !desktop && launchError}
      <Notice title={launchError} />
    {/if}
  {/if}
</div>

<style>
  .model-launcher {
    position: relative;
    min-width: 0;
  }
  .model-launcher.full-bleed {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;
  }
  .model-launcher.full-bleed > :global(*) {
    flex: 1;
    min-height: 0;
  }
  .model-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 12px;
    padding: 4px 0 6px;
  }
  /* The corner stays free for the message's hover actions. */
  @media (hover: hover) {
    .model-bar {
      padding-inline-end: 176px;
    }
  }
  .model-bar__name {
    display: inline-flex;
    align-items: baseline;
    gap: 8px;
    overflow: hidden;
    min-width: 0;
    max-width: 100%;
    font: var(--w-t-mono);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .model-bar__name b {
    color: var(--w-faint);
    font: var(--w-t-kicker);
    letter-spacing: 0.06em;
  }
  .model-bar__acts {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
  }
  .model-card {
    display: grid;
    gap: 4px;
    min-width: 0;
    padding: 14px 16px;
    border: var(--w-bw) solid var(--w-line);
    border-radius: var(--radius-md);
  }
  .full-bleed > .model-card {
    flex: none;
    margin: 16px;
  }
  .model-card--native {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px 20px;
    margin-bottom: 8px;
  }
  .model-card--native > div {
    flex: 1 1 220px;
    min-width: 0;
  }
  .model-card strong {
    display: block;
    overflow: hidden;
    font: var(--w-t-label);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .model-card p {
    max-width: 60ch;
    margin: 4px 0 0;
    color: var(--w-mute);
    font: var(--w-t-caption);
  }
</style>
