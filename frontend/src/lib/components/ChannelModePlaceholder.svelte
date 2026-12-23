<script lang="ts">
	import { _ } from '$lib/i18n';
	import EmptyState from '$lib/components/ui/EmptyState.svelte';
	import type { IconName } from '$lib/components/ui/icons';
	import type { Channel } from '$lib/socket';

	let { channel, mode }: { channel: Channel | undefined; mode: 'forum' | 'wiki' | 'stage' } = $props();

	const icons: Record<string, IconName> = { forum: 'forum', wiki: 'book', stage: 'mic' };
	const known = $derived(mode in icons ? mode : 'other');
</script>

<section class="placeholder" aria-label={channel?.name || $_(`channel_placeholder.${known}_heading`)}>
	<EmptyState icon={icons[mode] ?? 'hash'} title={$_(`channel_placeholder.${known}_heading`)} text={$_(`channel_placeholder.${known}_copy`)} />
</section>

<style>
	.placeholder {
		padding: 48px var(--w-gutter);
	}
</style>
