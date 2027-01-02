<script lang="ts">
	import { get } from 'svelte/store';
	import { _ } from '$lib/i18n';
	import WhiteboardLayerThumbnail from './WhiteboardLayerThumbnail.svelte';
	import Icon from './ui/Icon.svelte';
	import { boardStore, elements, layers, lookOnly, selection, activeLayerId } from '$lib/whiteboard/boardStore';
	import type { WhiteboardLayer } from '$lib/whiteboard/boardTypes';
	import { layerAllowsErasing } from '$lib/whiteboard/layerEditingLocks';
	import { toast } from '$lib/toast';
	import { MAX_WHITEBOARD_LAYERS, sortWhiteboardLayers, WHITEBOARD_BLEND_MODES, blendModeLabel } from '$lib/whiteboard/layers';

	$: stackLayers = [...sortWhiteboardLayers($layers)].reverse();
	$: activeLayer = stackLayers.find((layer) => layer.id === $activeLayerId) || stackLayers[0] || null;
	$: selectedCount = $selection.size;
	$: noMore = stackLayers.length >= MAX_WHITEBOARD_LAYERS;
	$: activeAt = stackLayers.findIndex((layer) => layer.id === activeLayer?.id);
	$: held = !!activeLayer && !layerAllowsErasing(activeLayer);
	$: locks = activeLayer ? [
		{ key: 'locked', label: 'wb.lock_everything', tip: 'wb.lock_everything_tip', on: activeLayer.locked },
		{ key: 'lockPosition', label: 'wb.lock_position', tip: 'wb.lock_position_tip', on: !!activeLayer.lockPosition },
		{ key: 'lockPixels', label: 'wb.lock_content', tip: 'wb.lock_content_tip', on: !!activeLayer.lockPixels },
		...(activeLayer.mode === 'raster' ? [{ key: 'lockAlpha', label: 'wb.lock_transparency', tip: 'wb.lock_transparency_tip', on: !!activeLayer.lockAlpha }] : [])
	] : [];
	let draggedLayerId = '';
	let renamingLayerId = '';
	let renameValue = '';

	function startRename(layer: { id: string; name: string }) {
		if ($lookOnly) return;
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
		const value = renameValue.trim();
		if (value) boardStore.renameLayer(layerId, value);
		renamingLayerId = '';
	}

	function cancelRename() {
		renamingLayerId = '';
	}

	function createLayer(mode: 'vector' | 'raster' = 'vector'): void {
		if (mode === 'raster') {
			const next = boardStore.addRasterLayer(`${$_('wb.layer_paint')} ${stackLayers.filter((layer) => layer.mode === 'raster').length + 1}`);
			boardStore.setActiveLayerId(next.id);
			return;
		}
		const next = boardStore.addLayer({
			name: $_('wb.layer_number', { values: { number: stackLayers.length + 1 } }),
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

	function deleteLayer({ id, name, mode }: WhiteboardLayer): void {
		const empty = mode !== 'raster' && !get(elements).some((element) => element.layerId === id);
		boardStore.deleteLayer(id);
		if (!empty) toast($_('wb.layer_deleted', { values: { name } }));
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
			<div class="layer-panel-subtitle">{$_('wb.layer_count', { values: { count: stackLayers.length } })}</div>
		</div>
		<div class="layer-add-actions" role="group" aria-label={$_('wb.add_layer')}>
			<button type="button" class="w-btn w-btn--sm" disabled={noMore || $lookOnly} on:click={() => createLayer('vector')}><Icon name="plus" size={14} /><span>{$_('wb.layer_vector')}</span></button>
			<button type="button" class="w-btn w-btn--sm" disabled={noMore || $lookOnly} on:click={() => createLayer('raster')}><Icon name="plus" size={14} /><span>{$_('wb.layer_paint')}</span></button>
		</div>
	</header>
	{#if $lookOnly}<p class="layer-no-more" role="status">{$_('wb.layers_look_only')}</p>{:else if noMore}<p class="layer-no-more" role="status">{$_('wb.no_more_layers', { values: { count: MAX_WHITEBOARD_LAYERS } })}</p>{/if}

	{#if activeLayer && !$lookOnly}
		<section class="layer-inspector" aria-label={$_('wb.selected_layer')}>
			<div class="inspector-topline">
				<span class="inspector-name">{activeLayer.name}</span>
				<span class="inspector-kind">{$_(activeLayer.mode === 'raster' ? 'wb.layer_paint' : 'wb.layer_vector')}</span>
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
			<div class="inspector-row layer-locks" role="group" aria-label={$_('wb.layer_locks')}>
				<span>{$_('wb.lock')}</span>
				<div>
					{#each locks as { key, label, tip, on } (key)}
						<button type="button" class="w-btn w-btn--sm" data-lock={key} aria-pressed={on} on:click={() => boardStore.updateLayer(activeLayer.id, { [key]: !on })} title={$_(tip)}>{#if on}<Icon name="lock" size={14} />{/if}<span>{$_(label)}</span></button>
					{/each}
				</div>
			</div>
			<div class="inspector-actions">
				<button type="button" class="w-ibtn w-ibtn--sm" disabled={activeAt === 0} on:click={() => moveLayerVisually(activeLayer.id, 'up')} aria-label={$_('wb.bring_forward')} title={$_('wb.bring_forward')}><Icon name="arrowUp" size={16} /></button>
				<button type="button" class="w-ibtn w-ibtn--sm" disabled={activeAt === stackLayers.length - 1} on:click={() => moveLayerVisually(activeLayer.id, 'down')} aria-label={$_('wb.send_backward')} title={$_('wb.send_backward')}><Icon name="arrowDown" size={16} /></button>
				{#if selectedCount > 0}<button type="button" class="w-btn w-btn--sm" on:click={() => assignSelection(activeLayer.id)} title={$_('wb.move_selection_tip', { values: { count: selectedCount, layer: activeLayer.name } })}>{$_('wb.move_selection_here')}</button>{/if}
				<button type="button" class="w-btn w-btn--sm w-btn--danger" on:click={() => deleteLayer(activeLayer)} disabled={held || stackLayers.length <= 1} title={$_('wb.delete_layer')}>{$_('wb.delete')}</button>
			</div>
			{#if held && stackLayers.length > 1}<p class="layer-no-more">{$_('wb.unlock_to_delete')}</p>{/if}
		</section>
	{/if}
	<div class="layer-list" role="list">
		{#each stackLayers as layer (layer.id)}
			<div
				class="layer-row"
				class:active={layer.id === $activeLayerId}
				role="listitem"
				draggable={!$lookOnly}
				on:dragstart={() => (draggedLayerId = layer.id)}
				on:dragover|preventDefault
				on:drop|preventDefault={() => dropLayer(layer.id)}
			>
				<button type="button" class="layer-select" on:click={() => selectLayer(layer.id)} aria-label={$_('wb.select_layer', { values: { name: layer.name } })}>
					{#if !$lookOnly}<span class="layer-row-handle"><Icon name="grip" size={14} /></span>{/if}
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
					<button type="button" class="layer-name-btn" title={$lookOnly ? layer.name : $_('wb.double_click_rename')} on:click={() => selectLayer(layer.id)} on:dblclick={() => startRename(layer)} on:keydown={(e) => { if (e.key === 'F2' && !$lookOnly) startRename(layer); }}>
						{layer.name}
					</button>
				{/if}
				<button type="button" class="layer-icon-btn" class:off={!layer.visible} disabled={$lookOnly} on:click={() => toggleLayerVisible(layer.id, !layer.visible)} aria-label={$_(layer.visible ? 'wb.hide_layer' : 'wb.show_layer', { values: { name: layer.name } })} title={$_(layer.visible ? 'wb.hide_layer' : 'wb.show_layer', { values: { name: layer.name } })}><Icon name={layer.visible ? 'eye' : 'eyeOff'} size={16} /></button>
				<button type="button" class="layer-icon-btn" class:off={!layer.locked} disabled={$lookOnly} on:click={() => toggleLayerLocked(layer.id, !layer.locked)} aria-label={$_(layer.locked ? 'wb.unlock_layer' : 'wb.lock_layer', { values: { name: layer.name } })} title={$_(layer.locked ? 'wb.unlock_layer' : 'wb.lock_layer', { values: { name: layer.name } })}><Icon name={layer.locked ? 'lock' : 'lockOpen'} size={16} /></button>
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
	.layer-locks {
		align-items: baseline;
	}
	.layer-locks div,
	.inspector-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
	}
	.layer-locks [aria-pressed='true'] {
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
		display: grid;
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
	.layer-icon-btn:disabled {
		color: var(--w-faint);
		cursor: default;
	}
	@media (max-width: 599px), (pointer: coarse) {
		.inspector-row :is(select, .opacity-number),
		.layer-name-input {
			height: 44px;
		}
		/* The letters are larger there. */
		.inspector-row .opacity-number {
			flex-basis: 64px;
			width: 64px;
		}
		.layer-row {
			grid-template-columns: auto minmax(0, 1fr) 44px 44px;
			gap: 4px;
		}
		.layer-icon-btn,
		.layer-name-btn {
			height: 44px;
		}
		.layer-icon-btn {
			width: 44px;
		}
	}
</style>
