<script lang="ts">
	import { _ } from '$lib/i18n';
	import type { LoreFileInfo } from '$lib/api/lore';
	import { buildLoreFileTree } from '$lib/lore/fileTree';
	import Icon from '$lib/components/ui/Icon.svelte';
	import TreeNode from './LoreTreeNode.svelte';

	interface Props {
		files: LoreFileInfo[];
		selectedPath: string | null;
		loading: boolean;
		onSelect: (path: string) => void;
		onOpen: (path: string) => void;
		onContextMenu: (path: string, event: MouseEvent, isFolder?: boolean) => void;
	}

	let { files, selectedPath, loading, onSelect, onOpen, onContextMenu }: Props = $props();

	let searchQuery = $state('');

	let tree = $derived(
		buildLoreFileTree(
			files.filter((f) => !searchQuery || f.path.toLowerCase().includes(searchQuery.toLowerCase()))
		)
	);
</script>

<div class="lore-file-tree">
	<label class="w-field w-field--chrome tree-search"><Icon name="search" /><input type="search" bind:value={searchQuery} placeholder={$_('lore_tree.search_placeholder')} aria-label={$_('lore_tree.search_label')} /></label>
	{#if loading}
		<div class="tree-skeleton" aria-hidden="true">{#each [70, 52, 84, 60, 44, 76, 58, 66] as width}<span class="w-skel" style:width={`${width}%`}></span>{/each}</div>
	{:else}
		<ul class="tree-root" role="tree" aria-label={$_('lore_tree.tree_label')}>
			<!-- Keyed by path: without keys, filtering/rebuilding the tree
			     scrambles per-node expansion state across unrelated folders. -->
			{#each tree as node (node.path)}
				<TreeNode {node} {selectedPath} {onSelect} {onOpen} {onContextMenu} />
			{/each}
		</ul>
	{/if}
</div>

<style>
	.lore-file-tree { display: flex; flex-direction: column; height: 100%; min-height: 0; }
	.tree-search { flex: none; width: auto; margin: 10px 12px 8px; }
	.tree-root { flex: 1; min-height: 0; margin: 0; padding: 0 8px 16px; overflow-y: auto; list-style: none; }
	.tree-skeleton { display: grid; gap: 14px; padding: 10px 20px; }
	.tree-skeleton span { height: 12px; }
</style>
