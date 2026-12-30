<!-- Share a post, a page, a work or a place into a channel. Opened from anywhere by shareStore.ts. -->
<script lang="ts">
	import { sendMessage } from '$lib/socket';
	import { _ } from '$lib/i18n';
	import { filterOutgoing } from '$lib/outgoingFilter';
	import { showToast } from '$lib/toast';
	import { buildSharePayload } from '$lib/shareToChannel';
	import type { ObjectRefRecord } from '$lib/objectRefRegistry';
	import { enterToWrite } from '$lib/writeElsewhere';
	import ChannelPickerDialog from './ChannelPickerDialog.svelte';

	let { record, onclose, overlayZIndex }: { record: ObjectRefRecord; onclose: () => void; overlayZIndex?: string } = $props();

	async function share(channelId: string, note: string): Promise<void> {
		const words = filterOutgoing(note);
		if (words === null) return;
		if (!(await enterToWrite(channelId))) { showToast($_('channel_picker.not_opened'), 'error'); return; }
		const { text, entities } = buildSharePayload(record, words);
		const result = await sendMessage(channelId, text, 'text', { entities });
		// Kept open on a failure, so the choice and the words are not lost.
		if (result.ok) onclose();
		else if (result.ok === false && !result.told) showToast($_('channel_picker.not_sent'), 'error');
	}
</script>

<ChannelPickerDialog title={$_('channel_picker.share_title')} what={record.title} action={$_('channel_picker.share')} note {overlayZIndex} onpick={share} {onclose} />
