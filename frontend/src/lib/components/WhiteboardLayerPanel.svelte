<script lang="ts">
	import { _ } from '$lib/i18n';
	import WhiteboardLayerThumbnail from './WhiteboardLayerThumbnail.svelte';
	import { boardStore, layers, selection, activeLayerId } from '$lib/whiteboard/boardStore';
	import { MAX_WHITEBOARD_LAYERS, sortWhiteboardLayers, WHITEBOARD_BLEND_MODES, blendModeLabel } from '$lib/whiteboard/layers';

	$: stackLayers = [...sortWhiteboardLayers($layers)].reverse();
	$: activeLayer = stackLayers.find((layer) => layer.id === $activeLayerId) || stackLayers[0] || null;
	$: selectedCount = $selection.size;
	$: noMore = stackLayers.length >= MAX_WHITEBOARD_LAYERS;
	let draggedLayerId = '';
	let renamingLayerId = '';
	let renameValue = '';

	function startRename(layer: { id: string; name: string }) {
		renamingLayerId = layer.id;
		renameValue = layer.name;
		queueMicrotask(() => {
			const el = document.getElementById(`layer-name-${layer.id}`) as HTMLInputElement | null;
			el?.select();
		});
	}

	function commitRename(layerId: string) {
		// With Escape the field goes, and tells that it lost the focus.
		if (renamingLayerId !== layerId) return;
		const value = renameValue.trim() || 'Layer';
		boardStore.renameLayer(layerId, value);
		renamingLayerId = '';
	}

	function cancelRename() {
		renamingLayerId = '';
	}

	function createLayer(mode: 'vector' | 'raster' = 'vector'): void {
		if (mode === 'raster') {
			const next = boardStore.addRasterLayer(`Paint ${stackLayers.filter((layer) => layer.mode === 'raster').length + 1}`);
			boardStore.setActiveLayerId(next.id);
			return;
		}
		const next = boardStore.addLayer({
			name: `Layer ${stackLayers.length + 1}`,
			kind: 'content',
			visible: true,
			locked: false,
			opacity: 1,
			order: stackLayers.length
		});
		boardStore.setActiveLayerId(next.id);
	}

	function selectLayer(id: string): void {
		boardStore.setActiveLayerId(id);
	}

	function renameLayer(id: string, value: string): void {
		boardStore.renameLayer(id, value);
	}

	function toggleLayerVisible(id: string, visible: boolean): void {
		boardStore.setLayerVisible(id, visible);
	}

	function toggleLayerLocked(id: string, locked: boolean): void {
		boardStore.setLayerLocked(id, locked);
	}

	function setLayerOpacity(id: string, value: number): void {
		boardStore.setLayerOpacity(id, value);
	}

	function setLayerBlendMode(id: string, mode: string): void {
		boardStore.updateLayer(id, { blendMode: mode });
	}

	function moveLayerVisually(id: string, visualDir: 'up' | 'down'): void {
		boardStore.reorderLayer(id, visualDir === 'up' ? 'forward' : 'backward');
	}

	function deleteLayer(id: string): void {
		boardStore.deleteLayer(id);
	}

	function assignSelection(id: string): void {
		boardStore.assignSelectionToLayer(id);
	}

	function dropLayer(targetId: string): void {
		if (!draggedLayerId || draggedLayerId === targetId) return;
		const sorted = sortWhiteboardLayers($layers);
		const from = sorted.findIndex((layer) => layer.id === draggedLayerId);
		const to = sorted.findIndex((layer) => layer.id === targetId);
		if (from < 0 || to < 0) return;
		boardStore.moveLayerToIndex(draggedLayerId, to);
		draggedLayerId = '';
	}
</script>

<div class="layer-panel" aria-label={$_('wb.layers_label')}>
	<header class="layer-panel-header">
		<div>
			<div class="layer-panel-title">{$_('wb.layers')}</div>
			<div class="layer-panel-subtitle">{stackLayers.length} {stackLayers.length === 1 ? 'layer' : 'layers'}</div>
		</div>
		<div class="layer-add-actions" role="group" aria-label={$_('wb.add_layer')}>
			<button type="button" class="w-btn w-btn--sm" disabled={noMore} on:click={() => createLayer('vector')}>{$_('wb.add_vector')}</button>
			<button type="button" class="w-btn w-btn--sm" disabled={noMore} on:click={() => createLayer('raster')}>{$_('wb.add_paint')}</button>
		</div>
	</header>
	{#if noMore}<p class="layer-no-more" role="status">{$_('wb.no_more_layers', { values: { count: MAX_WHITEBOARD_LAYERS } })}</p>{/if}

	{#if activeLayer}
		<section class="layer-inspector" aria-label={$_('wb.selected_layer')}>
			<div class="inspector-topline">
				<span class="inspector-name">{activeLayer.name}</span>
				<span class="inspector-kind">{activeLayer.mode === 'raster' ? 'Paint' : 'Vector'}</span>
			</div>
			<label class="inspector-row">
				<span>{$_('wb.opacity')}</span>
				<input class="w-range" type="range" min="0" max="1" step="0.01" style="--w-range-fill: {activeLayer.opacity * 100}%" value={activeLayer.opacity} on:input={(e) => setLayerOpacity(activeLayer.id, Number((e.currentTarget as HTMLInputElement).value))} />
				<input class="opacity-number" aria-label={$_('wb.layer_opacity_percent')} type="number" min="0" max="100" step="1" value={Math.round(activeLayer.opacity * 100)} on:change={(e) => { const value = (e.currentTarget as HTMLInputElement).valueAsNumber; if (Number.isFinite(value)) setLayerOpacity(activeLayer.id, Math.max(0, Math.min(100, value)) / 100); }} /><span>%</span>
			</label>
			<label class="inspector-row">
				<span>{$_('wb.blend')}</span>
				<select value={activeLayer.blendMode || 'source-over'} on:change={(e) => setLayerBlendMode(activeLayer.id, (e.currentTarget as HTMLSelectElement).value)}>
					{#each WHITEBOARD_BLEND_MODES as mode}
						<option value={mode}>{blendModeLabel(mode)}</option>
					{/each}
				</select>
			</label>
			<div class="layer-locks" role="group" aria-label={$_('wb.layer_locks')}>
                <button type="button" class="w-btn w-btn--sm" aria-pressed={!!activeLayer.lockPosition} on:click={() => boardStore.updateLayer(activeLayer.id, { lockPosition: !activeLayer.lockPosition })} title={$_('wb.lock_position_tip')}>{$_('wb.lock_position')}</button>
                <button type="button" class="w-btn w-btn--sm" aria-pressed={!!activeLayer.lockPixels} on:click={() => boardStore.updateLayer(activeLayer.id, { lockPixels: !activeLayer.lockPixels })} title={$_('wb.lock_content_tip')}>{$_('wb.lock_content')}</button>
                {#if activeLayer.mode === 'raster'}<button type="button" class="w-btn w-btn--sm" aria-pressed={!!activeLayer.lockAlpha} on:click={() => boardStore.updateLayer(activeLayer.id, { lockAlpha: !activeLayer.lockAlpha })} title={$_('wb.lock_transparency_tip')}>{$_('wb.lock_transparency')}</button>{/if}
            </div>
			<div class="inspector-actions">
				<button type="button" class="w-btn w-btn--sm" aria-pressed={activeLayer.locked} on:click={() => toggleLayerLocked(activeLayer.id, !activeLayer.locked)}>{activeLayer.locked ? 'Unlock layer' : 'Lock layer'}</button>
				<button type="button" class="w-btn w-btn--sm" on:click={() => moveLayerVisually(activeLayer.id, 'up')} title={$_('wb.bring_forward')}>↑</button>
				<button type="button" class="w-btn w-btn--sm" on:click={() => moveLayerVisually(activeLayer.id, 'down')} title={$_('wb.send_backward')}>↓</button>
				{#if selectedCount > 0}<button type="button" class="w-btn w-btn--sm" on:click={() => assignSelection(activeLayer.id)} title={$_('wb.move_selection_tip', { values: { count: selectedCount, layer: activeLayer.name } })}>{$_('wb.move_selection_here')}</button>{/if}
				<button type="button" class="w-btn w-btn--sm w-btn--danger" on:click={() => deleteLayer(activeLayer.id)} disabled={stackLayers.length <= 1} title={$_('wb.delete_layer')}>{$_('wb.delete')}</button>
			</div>
		</section>
	{/if}
	<div class="layer-list" role="list">
		{#each stackLayers as layer (layer.id)}
			<div
				class="layer-row"
				class:active={layer.id === $activeLayerId}
				role="listitem"
				draggable="true"
				on:dragstart={() => (draggedLayerId = layer.id)}
				on:dragover|preventDefault
				on:drop|preventDefault={() => dropLayer(layer.id)}
			>
				<button type="button" class="layer-select" on:click={() => selectLayer(layer.id)} aria-label={`Select ${layer.name}`}>
					<span class="layer-row-handle" aria-hidden="true">⠿</span>
					<WhiteboardLayerThumbnail {layer} />
				</button>
				{#if renamingLayerId === layer.id}
					<input
						id="layer-name-{layer.id}"
						class="layer-name-input"
						value={renameValue}
						on:input={(e) => (renameValue = (e.currentTarget as HTMLInputElement).value)}
						on:blur={() => commitRename(layer.id)}
						on:keydown={(e) => {
							if (e.key === 'Enter') (e.currentTarget as HTMLInputElement).blur();
							if (e.key === 'Escape') cancelRename();
						}}
					/>
				{:else}
					<button type="button" class="layer-name-btn" title={$_('wb.double_click_rename')} on:click={() => selectLayer(layer.id)} on:dblclick={() => startRename(layer)}>
						{layer.name}
					</button>
				{/if}
				<button type="button" class="layer-icon-btn" class:off={!layer.visible} on:click={() => toggleLayerVisible(layer.id, !layer.visible)} aria-label={layer.visible ? `Hide ${layer.name}` : `Show ${layer.name}`} title={layer.visible ? 'Hide' : 'Show'}>
					{#if layer.visible}<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2.5 10s2.5-4 7.5-4 7.5 4 7.5 4-2.5 4-7.5 4-7.5-4-7.5-4Z"/><circle cx="10" cy="10" r="1.8"/></svg>{:else}<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><path d="m4 4 12 12M8.3 5.2A8.6 8.6 0 0 1 10 5c5 0 7.5 5 7.5 5a12 12 0 0 1-2.1 2.6M5.4 7.1C3.5 8.2 2.5 10 2.5 10s2.5 4 7.5 4c.6 0 1.2-.1 1.7-.2"/></svg>{/if}
				</button>
				<button type="button" class="layer-icon-btn" class:off={!layer.locked} on:click={() => toggleLayerLocked(layer.id, !layer.locked)} aria-label={layer.locked ? `Unlock ${layer.name}` : `Lock ${layer.name}`} title={layer.locked ? 'Unlock' : 'Lock'}>
					{#if layer.locked}<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="4" y="8" width="12" height="9" rx="1.5"/><path d="M6.5 8V6a3.5 3.5 0 0 1 7 0v2"/></svg>{:else}<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="4" y="8" width="12" height="9" rx="1.5"/><path d="M6.5 8V6a3.5 3.5 0 0 1 5.2-3.1"/></svg>{/if}
				</button>
			</div>
		{/each}
	</div>

</div>

<style>
	.layer-panel {
		display: flex;
		flex-direction: column;
		gap: 14px;
		min-height: 0;
		padding: 14px 16px;
		color: var(--w-text);
		font: var(--w-t-ui);
	}
	.layer-panel-header,
	.inspector-topline,
	.inspector-row,
	.inspector-actions,
	.layer-locks {
		display: flex;
		align-items: center;
		gap: 8px;
	}
	.layer-panel-header {
		justify-content: space-between;
	}
	/* The panel's own title already says Layers. */
	.layer-panel-title {
		display: none;
	}
	.layer-no-more {
		margin: 0;
	}
	.layer-panel-subtitle,
	.layer-no-more,
	.inspector-kind,
	.inspector-row span:first-child {
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.layer-add-actions {
		display: flex;
		gap: 6px;
	}
	.layer-inspector {
		display: grid;
		gap: 10px;
		padding-block: 12px;
		border-block: var(--w-bw) solid var(--w-line);
	}
	.inspector-topline {
		align-items: baseline;
		justify-content: space-between;
	}
	.inspector-name {
		font: var(--w-t-label);
	}
	.inspector-row span:first-child {
		flex: 0 0 56px;
	}
	.inspector-row :is(select, .opacity-number),
	.layer-name-input {
		min-width: 0;
		height: 30px;
		padding: 0 8px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-md);
		background: var(--w-sink);
		color: var(--w-text);
		font: var(--w-t-small);
	}
	.inspector-row select,
	.inspector-row .w-range {
		flex: 1;
		min-width: 0;
	}
	.inspector-row .opacity-number {
		flex: 0 0 52px;
		width: 52px;
		box-sizing: border-box;
	}
	.layer-locks,
	.inspector-actions {
		flex-wrap: wrap;
		gap: 6px;
	}
	:is(.layer-locks, .inspector-actions) [aria-pressed='true'] {
		border-color: var(--w-accent);
		background: var(--w-raise);
	}
	.layer-list {
		display: flex;
		flex-direction: column;
		gap: 2px;
		min-height: 0;
		margin-inline: -8px;
		overflow: auto;
	}
	.layer-row {
		display: grid;
		grid-template-columns: auto minmax(0, 1fr) 28px 28px;
		align-items: center;
		gap: 8px;
		padding: 6px 8px;
		border-radius: var(--radius-sm);
	}
	.layer-row:hover {
		background: var(--w-lift);
	}
	.layer-row.active {
		background: var(--w-raise);
	}
	.layer-select {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		padding: 0;
		border: 0;
		background: none;
		color: inherit;
		cursor: grab;
	}
	.layer-row-handle {
		color: var(--w-faint);
	}
	.layer-name-btn {
		min-width: 0;
		padding: 6px 0;
		overflow: hidden;
		border: 0;
		background: none;
		color: inherit;
		font: var(--w-t-label);
		text-align: start;
		text-overflow: ellipsis;
		white-space: nowrap;
		cursor: pointer;
	}
	.layer-icon-btn {
		display: grid;
		place-items: center;
		width: 28px;
		height: 28px;
		padding: 0;
		border: 0;
		border-radius: var(--radius-sm);
		background: none;
		color: var(--w-mute);
		cursor: pointer;
	}
	.layer-icon-btn:hover {
		color: var(--w-text);
	}
	.layer-icon-btn.off {
		color: var(--w-faint);
	}
	.layer-icon-btn svg {
		width: 16px;
		height: 16px;
	}
</style>
