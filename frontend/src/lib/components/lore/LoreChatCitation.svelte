<script lang="ts">
	import { _ } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { openLoreSurface } from '$lib/loreWorkspace';

	interface Props {
		path: string;
		startLine?: number;
		endLine?: number;
		channelId: string;
	}

	let { path, startLine, endLine, channelId }: Props = $props();
	let lineLabel = $derived(startLine ? (endLine && endLine !== startLine ? `:${startLine}-${endLine}` : `:${startLine}`) : '');

	function openCitation(): void {
		try {
			localStorage.setItem('wabi:lastLoreChannelId', channelId);
			localStorage.setItem('wabi:lore:pendingPath', path);
		} catch {
			// The Code surface remains useful when storage is unavailable.
		}
		openLoreSurface();
	}
</script>

<button type="button" class="chat-citation" title={$_('lore_ref.open', { values: { path: `${path}${lineLabel}` } })} onclick={openCitation}>
	<Icon name="code" size={12} />
	<span class="path">{path}</span>{#if lineLabel}<span class="lines">{lineLabel}</span>{/if}
</button>

<style>
	.chat-citation {
		display: inline-flex;
		align-items: center;
		max-width: 100%;
		height: 24px;
		padding: 0 8px;
		border: var(--w-bw) solid var(--w-line);
		border-radius: var(--radius-sm);
		background: var(--w-lift);
		color: var(--w-text);
		font: var(--w-t-mono);
		vertical-align: middle;
		cursor: pointer;
		transition: border-color var(--w-dur-1) var(--w-ease);
	}
	.chat-citation :global(svg) {
		margin-right: 6px;
		color: var(--w-mute);
	}
	.chat-citation:hover {
		border-color: var(--w-line-strong);
	}
	.path {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.lines {
		flex: none;
		color: var(--w-mute);
	}
</style>
