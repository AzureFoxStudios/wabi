<!--
	The edges of a window without the system's frame: it is resized from these. The main window has them
	(DesktopTitlebar.svelte), and a panel's own (PanelWindowFrame.svelte).
-->
<script lang="ts">
	import type { Window as NativeWindow } from '@tauri-apps/api/window';
	import { reportDesktopError } from '$lib/desktopShell';

	let { of }: { of: NativeWindow | undefined } = $props();
	const directions = ['North', 'NorthEast', 'East', 'SouthEast', 'South', 'SouthWest', 'West', 'NorthWest'] as const;

	function resize(event: PointerEvent, direction: typeof directions[number]) {
		if (event.button !== 0 || !of) return;
		event.preventDefault();
		void of.startResizeDragging(direction).catch(reportDesktopError);
	}
</script>

{#each directions as direction}
	<div class="window-edge" data-direction={direction} aria-hidden="true" onpointerdown={(event) => resize(event, direction)}></div>
{/each}

<style>
	.window-edge { position: fixed; z-index: 2147483647; }
	.window-edge[data-direction='North'] { top: 0; left: 8px; right: 8px; height: 3px; cursor: n-resize; }
	.window-edge[data-direction='South'] { bottom: 0; left: 8px; right: 8px; height: 4px; cursor: s-resize; }
	.window-edge[data-direction='East'] { right: 0; top: 8px; bottom: 8px; width: 4px; cursor: e-resize; }
	.window-edge[data-direction='West'] { left: 0; top: 8px; bottom: 8px; width: 4px; cursor: w-resize; }
	.window-edge[data-direction='NorthEast'] { top: 0; right: 0; width: 8px; height: 8px; cursor: ne-resize; }
	.window-edge[data-direction='NorthWest'] { top: 0; left: 0; width: 8px; height: 8px; cursor: nw-resize; }
	.window-edge[data-direction='SouthEast'] { bottom: 0; right: 0; width: 8px; height: 8px; cursor: se-resize; }
	.window-edge[data-direction='SouthWest'] { bottom: 0; left: 0; width: 8px; height: 8px; cursor: sw-resize; }
</style>
