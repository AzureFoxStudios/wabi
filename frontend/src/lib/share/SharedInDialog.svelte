<!-- What another app shared: look at it, take parts out, choose the room. Nothing is sent from here. -->
<script lang="ts">
	import { onDestroy, untrack } from 'svelte';
	import { get } from 'svelte/store';
	import { _ } from '$lib/i18n';
	import { currentUser, getDMOtherUser, userLookup } from '$lib/socket';
	import type { Channel } from '$lib/socket-types';
	import { composerEnhancementSettingsStore } from '$lib/composerEnhancements';
	import { composerPostingBlocked } from '$lib/components/chat/composerPrivacy';
	import { stagedFileKind, stagedFileMeta } from '$lib/components/chat/stagedFiles';
	import { fileExtLabel } from '$lib/components/message/messageItemUtils';
	import ChannelPickerDialog from '$lib/components/ChannelPickerDialog.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { neverACommand, sharedText, usableFiles, type SharedItem } from './sharedInbox';

	interface Props { item: SharedItem; oncancel: () => void; onchoose: (channelId: string, text: string, files: File[]) => void }
	let { item, oncancel, onchoose }: Props = $props();

	/** Rooms that open on something else than a message box. */
	const NO_MESSAGE_BOX = new Set(['category', 'planning', 'lore']);
	const limit = get(composerEnhancementSettingsStore).splitLargeMessagesInputMaxLength;
	const given = untrack(() => ({ text: sharedText(item), ...usableFiles(item) }));
	// A message box holds so much text; more than that travels as a text file, whole.
	const asFile = limit > 0 && given.text.length > limit;

	let text = $state(asFile ? '' : given.text);
	let rows = $state.raw((asFile ? [new File([given.text], 'shared-text.txt', { type: 'text/plain' }), ...given.files] : given.files)
		.map((file) => ({ file, thumb: file.type.startsWith('image/') ? URL.createObjectURL(file) : '' })));
	let failed = $state.raw(new Set<File>());
	onDestroy(() => { for (const { thumb } of rows) if (thumb) URL.revokeObjectURL(thumb); });

	function remove(row: (typeof rows)[number]): void {
		if (row.thumb) URL.revokeObjectURL(row.thumb);
		rows = rows.filter((other) => other !== row);
	}
	function nameOf(channel: Channel): string {
		return channel.type === 'dm' ? getDMOtherUser(channel, $currentUser, $userLookup)?.username || channel.name : channel.name;
	}
</script>

<ChannelPickerDialog
	title={$_('phone_share.title')}
	action={$_('phone_share.continue')}
	ready={Boolean(text.trim()) || rows.length > 0}
	focusSearch={false}
	{nameOf}
	fits={(channel) => !NO_MESSAGE_BOX.has(channel.type ?? '') && !composerPostingBlocked(channel.type, $currentUser?.highestRole)}
	onpick={(channelId) => onchoose(channelId, neverACommand(text.trim()), rows.map(({ file }) => file))}
	onclose={oncancel}
>
	{#snippet preview()}
		<p class="hint">{$_('phone_share.hint')}</p>
		{#if given.text && !asFile}
			<textarea class="w-field words" rows="3" bind:value={text} maxlength={limit > 0 ? limit : undefined} aria-label={$_('phone_share.text')}></textarea>
		{/if}
		{#if rows.length}
			<div class="file-gallery files">
				<ul class="staged-list">
					{#each rows as row (row.file)}
						<li class="staged-file">
							<span class="staged-file__thumb">
								{#if stagedFileKind(row.file, Boolean(row.thumb), failed.has(row.file)) === 'image'}
									<img src={row.thumb} alt="" draggable="false" onerror={() => { failed = new Set(failed).add(row.file); }} />
								{:else}
									<span class="file-glyph" aria-hidden="true"><Icon name="file" size={30} stroke={1.5} /><span class="file-glyph__ext">{fileExtLabel(row.file.name)}</span></span>
								{/if}
							</span>
							<span class="staged-file__text">
								<span class="staged-file__name" title={row.file.name}>{row.file.name}</span>
								<span class="staged-file__meta">{stagedFileMeta(row.file)}</span>
							</span>
							<button type="button" class="w-ibtn staged-file__remove" aria-label={$_('file_upload_preview.remove_file', { values: { name: row.file.name } })} onclick={() => remove(row)}><Icon name="x" size={16} /></button>
						</li>
					{/each}
				</ul>
			</div>
		{/if}
		{#if given.left.length}<p class="hint" role="note">{$_('phone_share.left_out', { values: { names: given.left.join(', ') } })}</p>{/if}
	{/snippet}
</ChannelPickerDialog>

<style>
	.hint { margin: 0; color: var(--w-mute); font: var(--w-t-small); overflow-wrap: anywhere; }
	.words { width: 100%; height: auto; min-height: 76px; max-height: 30vh; padding-block: 8px; resize: none; }
	.files { margin: 0; padding: 0; border: 0; background: none; box-shadow: none; }
	.files .staged-list { max-height: min(28vh, 190px); }
</style>
