<script lang="ts">
	import Icon from '$lib/components/ui/Icon.svelte';
	import type { IconName } from '$lib/components/ui/icons';
	import { formatBytes, previewKind } from '$lib/lore/workspacePresentation';
	import type { FileTreeNode } from '$lib/lore/fileTree';
	import TreeNode from './LoreTreeNode.svelte';

	interface Props {
		node: FileTreeNode;
		selectedPath: string | null;
		onSelect: (path: string) => void;
		onOpen: (path: string) => void;
		onContextMenu: (path: string, event: MouseEvent, isFolder?: boolean) => void;
	}

	let { node, selectedPath, onSelect, onOpen, onContextMenu }: Props = $props();

	let expanded = $state(false);

	const GLYPHS = { image: 'image', video: 'video', audio: 'headphones', download: 'box' } as const;
	/** Pictures, sound and models are told apart from text, which is most of a project. */
	function fileIcon(path: string): IconName {
		const kind = previewKind(path);
		return kind === 'text' ? 'file' : GLYPHS[kind];
	}
</script>

{#if node.isFolder}
	<li role="treeitem" aria-expanded={expanded} aria-selected="false">
		<button
			type="button"
			class="node"
			onclick={() => expanded = !expanded}
			oncontextmenu={(e) => { e.preventDefault(); onContextMenu(node.path, e, true); }}
		>
			<Icon name={expanded ? 'chevDown' : 'chevRight'} size={14} />
			<span class="node__name node__name--folder">{node.name}</span>
		</button>
		{#if expanded && node.children.length > 0}
			<ul class="tree-children" role="group">
				{#each node.children as child (child.path)}
					<TreeNode node={child} {selectedPath} {onSelect} {onOpen} {onContextMenu} />
				{/each}
			</ul>
		{/if}
	</li>
{:else}
	<li role="treeitem" aria-selected={selectedPath === node.path}>
		<button
			type="button"
			class="node"
			class:selected={selectedPath === node.path}
			onclick={() => { onSelect(node.path); onOpen(node.path); }}
			oncontextmenu={(e) => { e.preventDefault(); onContextMenu(node.path, e); }}
		>
			<Icon name={fileIcon(node.path)} size={14} />
			<span class="node__name">{node.name}</span>
			{#if node.file}<span class="node__size">{formatBytes(node.file.size)}</span>{/if}
		</button>
	</li>
{/if}

<style>
	/* The rule under an open folder's own arrow carries the depth. */
	.tree-children { margin: 0 0 0 14px; padding: 0 0 0 6px; border-inline-start: var(--w-bw) solid var(--w-line); list-style: none; }
	.node { display: flex; align-items: center; gap: 8px; width: 100%; height: 28px; margin: 0; padding: 0 8px; border: 0; border-radius: var(--radius-sm); background: none; color: var(--w-mute); font: var(--w-t-small); text-align: start; cursor: pointer; }
	.node > :global(svg) { flex: none; color: var(--w-faint); }
	.node:is(:hover, .selected) { background: var(--w-raise); color: var(--w-text); }
	.node.selected > :global(svg) { color: var(--w-sig); }
	.node:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	.node__name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.node__name--folder { color: var(--w-text); }
	.node__size { flex: none; color: var(--w-faint); font: var(--w-t-micro); font-variant-numeric: tabular-nums; }
	@media (pointer: coarse) { .node { height: 44px; } }
</style>
