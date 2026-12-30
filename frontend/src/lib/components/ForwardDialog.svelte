<script lang="ts">
	import { get } from 'svelte/store';
	import { plainUploadUrl } from '$lib/fileLinks/uploadLinks';
	import type { Message } from '$lib/socket';
	import { currentChannel, socket, connected } from '$lib/socket';
	import { getWabiDB } from '$lib/wabidb';
	import { _ } from '$lib/i18n';
	import { filterOutgoing } from '$lib/outgoingFilter';
	import { tablesAsText } from '$lib/messageTables';
	import ChannelPickerDialog from './ChannelPickerDialog.svelte';

	export let visible: boolean = false;
	export let message: Message | null = null;

	async function forwardToChannel(channelId: string) {
		if (!message || !$socket) return;
		const text = filterOutgoing(message.text ?? '');
		if (text === null) return;

		const payload = {
			channelId,
			text,
			type: message.type,
			gifUrl: message.gifUrl,
			fileUrl: message.fileUrl && plainUploadUrl(message.fileUrl),
			fileName: message.fileName,
			fileSize: message.fileSize,
			files: message.files?.map((file) => ({ ...file, fileUrl: plainUploadUrl(file.fileUrl) }))
		};

		const db = getWabiDB();
		const online = get(connected);
		if (db && !online) {
			await db.enqueue({ scopeId: 'corechat', type: 'message', payload });
			visible = false;
			return;
		}

		$socket.emit('message', payload);

		visible = false;
	}

	$: what = message ? tablesAsText(message.text || message.fileName || '').replace(/\s+/g, ' ').trim().slice(0, 160) : '';
</script>

{#if visible && message}
	<ChannelPickerDialog title={$_('forward_dialog.title')} {what} action={$_('forward_dialog.send')} except={$currentChannel} onpick={forwardToChannel} onclose={() => (visible = false)} />
{/if}
