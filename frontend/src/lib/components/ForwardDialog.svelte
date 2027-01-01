<script lang="ts">
	import type { Message } from '$lib/socket';
	import { channels, currentChannel } from '$lib/socket';
	import { _ } from '$lib/i18n';
	import { forwardMessage } from '$lib/forwardMessage';
	import { quotedWords, quoteState } from '$lib/messageQuote';
	import { connected } from '$lib/socketConnectionState';
	import { isCovered } from '$lib/spoilers';
	import { showToast } from '$lib/toast';
	import ChannelPickerDialog from './ChannelPickerDialog.svelte';

	export let visible: boolean = false;
	export let message: Message | null = null;
	/** The room the message is in, where that is not the room on the stage. */
	export let roomId: string | null = null;

	$: from = roomId || $currentChannel;
	$: roomHides = Boolean($channels.find((channel) => channel.id === from)?.forceSpoiler);

	const WHY: Record<string, string> = { files_stay: 'forward_dialog.file_stays', closed: 'channel_picker.not_opened', live: 'chat_composer.live_no_files' };

	async function forwardTo(channelId: string) {
		if (!message) return;
		const sent = message;
		const result = await forwardMessage(channelId, sent, roomHides).catch((error) => { console.warn('[forward] not sent:', error); return null; });
		if (result?.ok) {
			if (result.queuedOffline) showToast($_($connected ? 'delivery.waiting' : 'delivery.queued'), 'info');
			// On a slow line the person may have closed it meanwhile, and opened it for another message.
			if (message === sent) visible = false;
		}
		// Kept open, so the choice is not lost.
		else if (!result?.told) showToast($_(WHY[result?.reason ?? ''] ?? 'channel_picker.not_sent'), 'error');
	}

	$: state = message ? quoteState(message, $isCovered, roomHides) : 'open';
	$: what = state === 'sealed' ? $_('messages.opening_encrypted') : state === 'covered' ? $_('gallery.spoiler')
		: quotedWords(message?.text || message?.fileName).replace(/\s+/g, ' ').trim().slice(0, 160);
</script>

{#if visible && message}
	<ChannelPickerDialog title={$_('forward_dialog.title')} {what} action={$_('forward_dialog.send')} except={from} onpick={forwardTo} onclose={() => (visible = false)} />
{/if}
