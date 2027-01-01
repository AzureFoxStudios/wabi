<!--
	Choose a channel to send something to: forwarding a message, sharing a post, a page or a work.
	Picking a row only selects it; nothing is sent until the button is pressed.
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import { channels, currentUser, userLookup } from '$lib/socket';
	import type { Channel } from '$lib/socket-types';
	import { _ } from '$lib/i18n';
	import { channelGlyph, takesMessages } from '$lib/channelGlyph';
	import { roomName } from '$lib/pickableRooms';
	import BaseModal from './BaseModal.svelte';
	import Icon from './ui/Icon.svelte';

	interface Props {
		title: string;
		/** What is being sent, in one line. */
		what?: string;
		action: string;
		/** A channel it makes no sense to pick, such as the one the message is already in. */
		except?: string | null;
		/** A channel that stands on top and is picked already, such as the one that is open. */
		first?: string | null;
		/** Offers a line of the sender's own to go with it. */
		note?: boolean;
		overlayZIndex?: string;
		/** What is being sent, when one line does not say it. */
		preview?: Snippet;
		/** A list of a few rows, where what stands above it needs the room. */
		short?: boolean;
		/** False while there is nothing to send. */
		ready?: boolean;
		/** Off where the search field would raise a phone's keyboard over the preview. */
		focusSearch?: boolean;
		/** The kinds of channel this person can send it to. All that take messages from them without it. */
		takes?: (type: string | null | undefined, highestRole: string | null | undefined) => boolean;
		/** Leaves out channels this cannot go to. */
		fits?: (channel: Channel) => boolean;
		onpick: (channelId: string, note: string) => void | Promise<void>;
		onclose: () => void;
	}
	let { title, what = '', action, except = null, first = null, note = false, overlayZIndex, preview, short = false, ready = true, focusSearch = true, takes = takesMessages, fits = () => true, onpick, onclose }: Props = $props();

	let query = $state('');
	let words = $state('');
	// svelte-ignore state_referenced_locally -- picked when it opens; after that the person picks
	let chosen = $state<string | null>(first);
	let busy = $state(false);
	const rooms = $derived($channels.filter((channel) => channel.id !== except && takes(channel.type, $currentUser?.highestRole) && fits(channel))
		.map((channel) => ({ id: channel.id, type: channel.type, name: roomName(channel, $currentUser, $userLookup) })));
	const rows = $derived.by(() => {
		const wanted = query.trim().toLowerCase().replace(/^#/, '');
		return rooms.filter((channel) => channel.name.toLowerCase().includes(wanted))
			.sort((a, b) => Number(b.id === first) - Number(a.id === first));
	});
	const target = $derived(rows.find((channel) => channel.id === chosen) ?? null);

	async function send(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		// Enter in the search box takes the only match.
		const id = target?.id ?? (rows.length === 1 ? rows[0].id : null);
		if (!id || busy || !ready) return;
		busy = true;
		try { await onpick(id, words.trim()); } finally { busy = false; }
	}
</script>

<BaseModal isOpen onClose={onclose} size="sm" padded {title} {overlayZIndex} initialFocus={focusSearch ? '#channel-picker-search' : null}>
	<form id="channel-picker" onsubmit={send}>
		{#if what}<p class="what">{what}</p>{/if}
		{@render preview?.()}
		<label class="w-field"><Icon name="search" /><input id="channel-picker-search" type="search" placeholder={$_('channel_picker.search')} aria-label={$_('channel_picker.search')} bind:value={query} /></label>
		<div class="rows" class:rows--few={short} role="radiogroup" aria-label={$_('channel_picker.channels')}>
			{#each rows as channel (channel.id)}
				{@const glyph = channelGlyph(channel.type)}
				<label class="row" class:on={chosen === channel.id}>
					<input class="sr-only" type="radio" name="channel" value={channel.id} bind:group={chosen} />
					<span class="row__glyph" aria-hidden="true">{#if glyph}<Icon name={glyph} size={16} />{:else}#{/if}</span>
					<span class="row__name">{channel.name}</span>
					{#if chosen === channel.id}<Icon name="check" size={16} />{/if}
				</label>
			{:else}<p class="none">{$_('channel_picker.none')}</p>{/each}
		</div>
		{#if note}<input class="w-field" bind:value={words} maxlength="500" placeholder={$_('channel_picker.note')} aria-label={$_('channel_picker.note')} />{/if}
	</form>
	<footer class="w-dialog__foot" slot="footer">
		<button type="button" class="w-btn w-btn--quiet" onclick={onclose}>{$_('common.cancel')}</button>
		<button type="submit" form="channel-picker" class="w-btn w-btn--primary" disabled={busy || !ready || !target}>{action}</button>
	</footer>
</BaseModal>

<style>
	form { display: flex; flex-direction: column; gap: 12px; padding-bottom: 16px; }
	.what { margin: 0; overflow: hidden; color: var(--w-mute); font: var(--w-t-ui); text-overflow: ellipsis; white-space: nowrap; }
	.rows { display: flex; flex-direction: column; gap: 1px; height: min(264px, 40vh); margin-inline: -8px; overflow-y: auto; }
	.rows--few { height: min(176px, 22vh); min-height: 102px; }
	.row { position: relative; display: flex; flex: none; align-items: center; gap: 10px; height: 34px; padding: 0 10px 0 8px; border-radius: var(--radius-md); color: var(--w-mute); font: var(--w-t-ui); cursor: pointer; }
	.row:hover, .row.on { background: var(--w-raise); color: var(--w-text); }
	.row:has(:focus-visible) { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	.row__glyph { display: grid; place-items: center; width: 16px; color: var(--w-faint); font: var(--w-t-ui); }
	.row.on .row__glyph, .row.on > :global(svg:last-child) { color: var(--w-sig); }
	.row__name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	.none { margin: 0; padding: 8px; color: var(--w-mute); font: var(--w-t-small); }
	@media (pointer: coarse) { .row { height: 44px; } }
</style>
