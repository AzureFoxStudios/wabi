<script lang="ts">
	import { thing } from '$lib/context-menu/thing';
	import { loreFileLink } from '$lib/context-menu/thingLinks';
	import { _ } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { getAuthToken } from '$lib/authSession';
	import { getServerUrl } from '$lib/serverUrl';
	import { parseLoreChannelId, getSignedLoreUrl } from '$lib/api/lore';
	import type { LoreCitationRef } from '$lib/business/types';

	/**
	 * Compact lore file-reference chips for planner items (tasks).
	 * Renders nothing when there are no refs. Clicking a chip opens the file
	 * at its line range in a new tab via a signed lore URL. Inert-safe: if
	 * the addon is missing the fetch fails and we fall back to no-op.
	 */
	export let refs: LoreCitationRef[] = [];
	export let size: 'xs' | 'sm' = 'xs';

	let busy = false;

	function chipLabel(ref: LoreCitationRef): string {
		const file = ref.path.split('/').pop() || ref.path;
		if (ref.startLine && ref.endLine && ref.endLine !== ref.startLine) return `${file}:${ref.startLine}-${ref.endLine}`;
		if (ref.startLine) return `${file}:${ref.startLine}`;
		return file;
	}

	async function open(ref: LoreCitationRef): Promise<void> {
		if (busy) return;
		busy = true;
		try {
			const token = getAuthToken();
			const numericId = parseLoreChannelId(ref.channelId);
			if (!token || !numericId) return;
			const url = await getSignedLoreUrl(token, numericId, ref.path);
			window.open(url, '_blank', 'noopener');
		} catch {
			// Addon absent or unreachable — chips are additive, stay silent.
		} finally {
			busy = false;
		}
	}
</script>

{#if refs.length > 0}
	<span class="lore-ref-chips" class:size-sm={size === 'sm'}>
		{#each refs as ref, i (ref.channelId + ':' + ref.path + ':' + (ref.startLine ?? 0) + ':' + i)}
			<button
				type="button"
				class="lore-ref-chip"
				use:thing={{ kind: 'file', title: chipLabel(ref), actions: () => ({ open: () => open(ref), href: loreFileLink(ref.channelId, ref.path) }) }}
				disabled={busy}
				title={$_('lore_ref.open', { values: { path: `${ref.path}${ref.startLine ? `:${ref.startLine}` : ''}` } })}
				on:click={() => open(ref)}
			>
				<Icon name="code" size={12} />
				<span>{chipLabel(ref)}</span>
			</button>
		{/each}
	</span>
{/if}

<style>
	.lore-ref-chips {
		display: inline-flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 4px;
	}
	.lore-ref-chip {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		max-width: 160px;
		height: 20px;
		padding: 0 6px;
		border: var(--w-bw) solid var(--w-line);
		border-radius: var(--radius-sm);
		background: none;
		color: var(--w-mute);
		font: var(--w-t-mono);
		cursor: pointer;
		transition: color var(--w-dur-1) var(--w-ease), border-color var(--w-dur-1) var(--w-ease);
	}
	.lore-ref-chip span {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.lore-ref-chip:hover:not(:disabled) {
		border-color: var(--w-line-strong);
		color: var(--w-text);
	}
	.lore-ref-chip:disabled {
		opacity: 0.55;
		cursor: wait;
	}
	.size-sm .lore-ref-chip {
		height: 24px;
		padding: 0 8px;
	}
</style>
