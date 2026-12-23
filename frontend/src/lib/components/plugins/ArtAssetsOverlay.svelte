<script lang="ts">
  import { askText } from '$lib/ask';
	import { _ } from '$lib/i18n';
  import { onMount } from 'svelte';
  import { getSocket } from '$lib/socket';

  interface AssetTransform {
    x: number;
    y: number;
    width: number;
    height: number;
    rotation: number;
    opacity: number;
    scaleX: number;
    scaleY: number;
    zIndex: number;
  }

  interface OverlayAsset {
    id: string;
    kind: 'image' | 'video' | 'gif' | 'shape' | 'text';
    name: string;
    source?: string;
    text?: string;
    locked: boolean;
    visible: boolean;
    transform: AssetTransform;
  }

  interface ScenePreset {
    id: string;
    name: string;
  }

  interface OverlayRoom {
    channelId: string;
    mode: 'open' | 'presenter';
    presenterUserId?: string;
    assets: OverlayAsset[];
    scenes: ScenePreset[];
    updatedAt: number;
    updatedBy?: string;
  }

  export let channelId: string;
  export let enabled = false;

  let room: OverlayRoom | null = null;
  let selectedAssetId: string | null = null;
  let draggingAssetId: string | null = null;
  let dragOffsetX = 0;
  let dragOffsetY = 0;
  let showSafeZones = false;

  const socket = getSocket();

  $: canEdit = Boolean(socket && room && (room.mode === 'open' || !room.presenterUserId || room.presenterUserId === socket.id));

  function emitAsset(event: string, payload: Record<string, any>): void {
    if (!socket || !channelId) return;
    socket.emit(event, { channelId, ...payload });
  }

  function requestState(): void {
    if (!socket || !channelId) return;
    socket.emit('asset:get-state', { channelId });
  }

  function onAssetState(state: OverlayRoom): void {
    if (!state || state.channelId !== channelId) return;
    room = state;
  }

  function onAssetError(payload: { message?: string }): void {
    if (payload?.message) {
      console.warn('[art-assets]', payload.message);
    }
  }

  function getAssetStyle(asset: OverlayAsset): string {
    const t = asset.transform;
    return [
      `left:${t.x}px`,
      `top:${t.y}px`,
      `width:${t.width}px`,
      `height:${t.height}px`,
      `opacity:${t.opacity}`,
      `z-index:${t.zIndex}`,
      `transform:rotate(${t.rotation}deg) scale(${t.scaleX},${t.scaleY})`,
      `display:${asset.visible ? 'block' : 'none'}`
    ].join(';');
  }

  function startDrag(event: PointerEvent, asset: OverlayAsset): void {
    if (!canEdit || asset.locked) return;

    draggingAssetId = asset.id;
    selectedAssetId = asset.id;
    dragOffsetX = event.clientX - asset.transform.x;
    dragOffsetY = event.clientY - asset.transform.y;

    window.addEventListener('pointermove', handleDragMove);
    window.addEventListener('pointerup', endDrag);
  }

  function handleDragMove(event: PointerEvent): void {
    if (!draggingAssetId || !room) return;
    const idx = room.assets.findIndex((a) => a.id === draggingAssetId);
    if (idx < 0) return;

    const current = room.assets[idx];
    const nextX = Math.max(0, Math.round(event.clientX - dragOffsetX));
    const nextY = Math.max(0, Math.round(event.clientY - dragOffsetY));

    const updated: OverlayAsset = {
      ...current,
      transform: {
        ...current.transform,
        x: nextX,
        y: nextY
      }
    };

    room = {
      ...room,
      assets: [...room.assets.slice(0, idx), updated, ...room.assets.slice(idx + 1)]
    };
  }

  function endDrag(): void {
    if (!draggingAssetId || !room) {
      draggingAssetId = null;
      window.removeEventListener('pointermove', handleDragMove);
      window.removeEventListener('pointerup', endDrag);
      return;
    }

    const asset = room.assets.find((a) => a.id === draggingAssetId);
    if (asset) {
      emitAsset('asset:update', {
        assetId: asset.id,
        transform: {
          x: asset.transform.x,
          y: asset.transform.y
        }
      });
    }

    draggingAssetId = null;
    window.removeEventListener('pointermove', handleDragMove);
    window.removeEventListener('pointerup', endDrag);
  }

  async function addImageAsset(): Promise<void> {
    if (!canEdit) return;
    const source = await askText({ title: $_('aao.asset_url'), placeholder: 'https://', confirm: $_('ask.add'), cancel: $_('common.cancel') });
    if (!source) return;
    const name = (await askText({ title: $_('aao.asset_name'), value: $_('aao.overlay_asset'), confirm: $_('ask.add'), cancel: $_('common.cancel') })) || $_('aao.overlay_asset');

    emitAsset('asset:add', {
      kind: 'image',
      source,
      name,
      transform: {
        x: 120,
        y: 120,
        width: 320,
        height: 180,
        zIndex: (room?.assets.length || 0) + 1
      }
    });
  }

  async function saveScene(): Promise<void> {
    if (!canEdit) return;
    const name = await askText({ title: $_('aao.scene_name'), value: $_('chat_bg.scene'), confirm: $_('common.save'), cancel: $_('common.cancel') });
    if (!name) return;
    emitAsset('asset:scene:save', { name });
  }

  function loadScene(event: Event): void {
    const value = (event.target as HTMLSelectElement).value;
    if (!value) return;
    emitAsset('asset:scene:load', { sceneId: value });
  }

  function toggleAssetLock(asset: OverlayAsset): void {
    if (!canEdit) return;
    emitAsset('asset:lock', { assetId: asset.id, locked: !asset.locked });
  }

  function toggleAssetVisibility(asset: OverlayAsset): void {
    if (!canEdit) return;
    emitAsset('asset:toggle-visible', { assetId: asset.id, visible: !asset.visible });
  }

  function removeAsset(asset: OverlayAsset): void {
    if (!canEdit) return;
    emitAsset('asset:remove', { assetId: asset.id });
    if (selectedAssetId === asset.id) selectedAssetId = null;
  }

  onMount(() => {
    if (!socket) return;
    socket.on('asset:state', onAssetState);
    socket.on('asset:error', onAssetError);
    requestState();

    return () => {
      socket.off('asset:state', onAssetState);
      socket.off('asset:error', onAssetError);
      window.removeEventListener('pointermove', handleDragMove);
      window.removeEventListener('pointerup', endDrag);
    };
  });

  $: if (enabled && socket) {
    requestState();
  }
</script>

{#if enabled}
  <div class="asset-overlay">
    <div class="overlay-toolbar">
      <button type="button" class="w-btn w-btn--sm w-btn--quiet" on:click={addImageAsset} disabled={!canEdit}>{$_('aao.add_asset')}</button>
      <button type="button" class="w-btn w-btn--sm w-btn--quiet" on:click={saveScene} disabled={!canEdit}>{$_('aao.save_scene')}</button>
      <button type="button" class="w-btn w-btn--sm w-btn--quiet" aria-pressed={showSafeZones} on:click={() => (showSafeZones = !showSafeZones)}>
        {showSafeZones ? $_('aao.hide_safe') : $_('aao.show_safe')}
      </button>
      <select class="w-field" aria-label={$_('aao.load_scene')} on:change={loadScene} disabled={!room || room.scenes.length === 0 || !canEdit}>
        <option value="">{$_('aao.load_scene')}</option>
        {#if room}
          {#each room.scenes as scene}
            <option value={scene.id}>{scene.name}</option>
          {/each}
        {/if}
      </select>
    </div>

    {#if room}
      <div class="asset-layer">
        {#if showSafeZones}
          <div class="safe-zone safe-zone-action"></div>
          <div class="safe-zone safe-zone-title"></div>
        {/if}
        {#each room.assets as asset (asset.id)}
          <div
            class="asset-item"
            class:selected={selectedAssetId === asset.id}
            style={getAssetStyle(asset)}
            role="button"
            tabindex="0"
            aria-label={$_('aao.select_asset', { values: { name: asset.name } })}
            on:pointerdown={(event) => startDrag(event, asset)}
            on:click={() => (selectedAssetId = asset.id)}
            on:keydown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                selectedAssetId = asset.id;
              }
            }}
          >
            {#if asset.kind === 'text'}
              <div class="asset-text">{asset.text || asset.name}</div>
            {:else if asset.source}
              <img src={asset.source} alt={asset.name} draggable="false" />
            {:else}
              <div class="asset-placeholder">{asset.name}</div>
            {/if}

            {#if selectedAssetId === asset.id}
              <div class="asset-actions">
                <button type="button" class="w-btn w-btn--sm w-btn--quiet" on:click|stopPropagation={() => toggleAssetLock(asset)}>{asset.locked ? $_('lore_channel.unlock') : $_('lore_channel.col_lock')}</button>
                <button type="button" class="w-btn w-btn--sm w-btn--quiet" on:click|stopPropagation={() => toggleAssetVisibility(asset)}>{asset.visible ? $_('model_inspect.hide') : $_('panels.show')}</button>
                <button type="button" class="w-btn w-btn--sm w-btn--quiet" on:click|stopPropagation={() => removeAsset(asset)}>{$_('profile_settings.remove')}</button>
              </div>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
  </div>
{/if}

<style>
  .asset-overlay,
  .asset-layer {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }
  .asset-overlay {
    z-index: 5;
  }
  .overlay-toolbar,
  .asset-actions {
    position: absolute;
    display: flex;
    align-items: center;
    gap: 2px;
    padding: 2px;
    border: var(--w-bw) solid var(--w-line-strong);
    border-radius: var(--radius-md);
    background: var(--w-bg2);
    pointer-events: auto;
  }
  .overlay-toolbar {
    top: 8px;
    left: 8px;
    max-width: calc(100% - 16px);
    flex-wrap: wrap;
  }
  .overlay-toolbar select {
    width: auto;
    min-height: 26px;
    padding-block: 0;
    font: var(--w-t-small);
  }
  .asset-item {
    position: absolute;
    border: 1px dashed transparent;
    cursor: move;
    pointer-events: auto;
    user-select: none;
    touch-action: none;
  }
  .asset-item.selected,
  .asset-item:focus-visible {
    border-color: var(--w-accent);
    outline: none;
  }
  .asset-item img,
  .asset-text,
  .asset-placeholder {
    display: grid;
    width: 100%;
    height: 100%;
    object-fit: contain;
    place-items: center;
  }
  /* Sits on the film itself, so it stays white on any theme. */
  .asset-text,
  .asset-placeholder {
    color: white;
    text-shadow: 0 1px 2px black;
  }
  .safe-zone {
    position: absolute;
    inset: 5%;
    border: 1px dashed white;
    opacity: 0.6;
  }
  .safe-zone-title {
    inset: 10%;
    border-color: var(--w-accent);
  }
  .asset-actions {
    bottom: calc(100% + 4px);
    left: 0;
  }
</style>
