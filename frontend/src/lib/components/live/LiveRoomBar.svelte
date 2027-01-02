<!-- Over the chat of a live room somebody went into: that they are in, and the way out. The chip under the field says that nothing is saved. -->
<script lang="ts">
	import { confirmAction } from '$lib/confirm';
	import { _ } from '$lib/i18n';

	let { onLeave }: { onLeave: () => void } = $props();

	async function leave(): Promise<void> {
		const agreed = await confirmAction({
			title: $_('live_leave.title'),
			body: `${$_('live_leave.scrollback')} ${$_('live_leave.rejoin')}`,
			confirm: $_('live_leave.leave'),
			cancel: $_('live_leave.stay')
		});
		if (agreed) onLeave();
	}
</script>

<div class="live-bar">
	<span class="live-state"><i class="w-dot w-dot--online" aria-hidden="true"></i>{$_('live.connected')}</span>
	<button type="button" class="w-btn w-btn--sm" onclick={() => void leave()}>{$_('live_leave.leave')}</button>
</div>

<style>
	.live-bar {
		display: flex;
		flex: none;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		box-sizing: border-box;
		min-height: 44px;
		padding: 6px var(--w-gutter);
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.live-state {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		font: var(--w-t-label-sm);
	}
</style>
