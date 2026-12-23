<script lang="ts">
	import { signedUploadUrl } from '$lib/fileLinks/uploadLinkStore';
	import { _ } from '$lib/i18n';
  import ContextMenu, { type MenuAnchor, type MenuEntry } from '$lib/components/context-menu/ContextMenu.svelte';
  import Icon from '$lib/components/ui/Icon.svelte';
  import { layoutStore } from '$lib/layoutStore';
  import { activeServerUrl } from '$lib/serverUrl';
  import { openModelAssetAt } from '$lib/modelOpenActions';
  import { modelFamily, modelWorkspaceLabel, safeModelSource, type ModelAsset, type ModelDestination } from '$lib/modelAttachmentPolicy';

  let { asset, disabled = false, onError = (_message: string) => {}, onDownload, onStopPreview, showSourceLink = false }:
    { asset: ModelAsset; disabled?: boolean; onError?: (message: string) => void;
      onDownload?: () => void | Promise<void>; onStopPreview?: () => void;
      showSourceLink?: boolean } = $props();
  let trigger = $state<HTMLButtonElement>();
  let anchor = $state<MenuAnchor | null>(null);
  const mobile = $derived(Boolean($layoutStore.isMobile));
  const sourceUrl = $derived(safeModelSource(asset.src));
  const blocked = $derived(disabled || !sourceUrl);
  const cadAsset = $derived(modelFamily(asset.fileName) === 'cad');

  $effect(() => {
    // A menu must not silently change its target while open (new file/server or a re-hidden spoiler).
    void asset.src; void asset.fileName; void disabled; void $activeServerUrl;
    anchor = null;
  });
  export function open(event?: MouseEvent | KeyboardEvent): void {
    if (blocked) return;
    event?.preventDefault(); event?.stopPropagation();
    const pointer = event instanceof MouseEvent && event.type === 'contextmenu' && (event.clientX !== 0 || event.clientY !== 0);
    const rect = trigger?.getBoundingClientRect();
    if (pointer) anchor = { left: event.clientX, right: event.clientX, top: event.clientY, bottom: event.clientY };
    else if (rect) anchor = { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
  }
  function choose(destination: ModelDestination): void {
    if (blocked) return;
    try { openModelAssetAt(asset, destination); onError(''); }
    catch (error) { onError(error instanceof Error ? error.message : $_('model_menu.workspace_error')); }
  }
  async function runFileAction(action: () => void | Promise<void>): Promise<void> {
    if (blocked) return;
    try { await action(); onError(''); }
    catch (error) { onError(error instanceof Error ? error.message : $_('model_menu.file_action_error')); }
  }
  const actionsLabel = $derived(cadAsset ? $_('model_menu.cad_actions') : $_('model_menu.model_actions'));
  const items = $derived<MenuEntry[]>([
    { id: 'workspace', label: modelWorkspaceLabel(asset.fileName), icon: 'expand', onSelect: () => choose({ kind: 'workspace' }) },
    ...(mobile ? [] : [{ id: 'dock', label: $_('model_menu.dock'), icon: 'sidebarRight', hint: $_('model_menu.dock_hint'), onSelect: () => choose({ kind: 'dock' }) } satisfies MenuEntry]),
    { id: 'file', type: 'separator' },
    ...(onStopPreview ? [{ id: 'stop', label: $_('model_menu.stop_preview'), icon: 'x', onSelect: () => runFileAction(onStopPreview) } satisfies MenuEntry] : []),
    ...(onDownload ? [{ id: 'download', label: $_('model_menu.download_original'), icon: 'download', onSelect: () => runFileAction(onDownload) } satisfies MenuEntry]
      : showSourceLink && sourceUrl ? [{ id: 'source', label: $_('model_menu.view_source'), icon: 'externalLink', onSelect: () => { void signedUploadUrl(sourceUrl).then((url) => window.open(url, '_blank', 'noopener,noreferrer')); } } satisfies MenuEntry] : [])
  ]);
</script>

<button class="w-ibtn w-ibtn--sm" type="button" bind:this={trigger} disabled={blocked} onclick={open}
  title={actionsLabel} aria-label={actionsLabel} aria-haspopup="menu" aria-expanded={Boolean(anchor)}><Icon name="more" /></button>
<ContextMenu open={Boolean(anchor)} {anchor} {items} ariaLabel={actionsLabel} headerLabel={asset.fileName} onClose={() => (anchor = null)} />
