<!-- A map into any channel: a message, a new post, or a wiki page. -->
<script lang="ts">
	import { get } from 'svelte/store';
	import { onDestroy, untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { openChannel } from '$lib/channelNavigation';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import ChannelPickerDialog from '$lib/components/ChannelPickerDialog.svelte';
	import { composerPostingBlocked } from '$lib/components/chat/composerPrivacy';
	import { createForumWorkspace } from '$lib/forumStore';
	import { prefersReducedMotion } from '$lib/motion/reducedMotion';
	import { filterOutgoing } from '$lib/outgoingFilter';
	import { roomName } from '$lib/pickableRooms';
	import { channels, currentUser, sendMessage, userLookup } from '$lib/socket';
	import { showToast, toast } from '$lib/toast';
	import { createWikiWorkspace, type WikiPage } from '$lib/wikiStore';
	import { enterToWrite } from '$lib/writeElsewhere';
	import { asBlock, flowNamed, overFlow, sketchOf, withTitle } from './fences';
	import FlowStage from './FlowStage.svelte';
	import { FlowRun } from './run.svelte';
	import { readFlowText } from './text';

	let { source, onsent, onclose }: { source: string; onsent?: () => void; onclose: () => void } = $props();

	/** Rooms with no place for a text. */
	const NOWHERE = new Set(['gallery', 'voice', 'reception', 'category', 'planning', 'lore']);
	const calm = prefersReducedMotion() || document.documentElement.dataset.motion === 'reduce';
	const { doc, mistakes } = untrack(() => readFlowText(source));
	/** Too long to be played anywhere: it would arrive as a wall of lines. */
	const tooLong = mistakes.some((one) => one.why === 'long');
	/** What cost the most: a map that arrives cut comes before a word it does not know. */
	const worst = mistakes.find((one) => one.why === 'long' || one.why === 'many') ?? mistakes[0];
	const run = new FlowRun(doc, calm);
	let name = $state(untrack(() => sketchOf(source).title));
	/** The wiki page that has a map with this name already. */
	let old = $state.raw<{ channelId: string; note: string; page: WikiPage } | null>(null);
	let busy = $state(false);
	/** Closed while it was still on its way. */
	let gone = false;
	onDestroy(() => (gone = true));

	const written = $derived(withTitle(source, name));
	const title = $derived(name.trim() || sketchOf(source).way.slice(0, 3).join(' → ') || $_('flow.map'));

	$effect(() => {
		run.see(true, true);
		return () => run.see(false);
	});
	$effect(() => (run.playing ? run.play() : undefined));

	/** Enter in a number field means that number. The window around it would take it for Send. */
	function enter(event: KeyboardEvent): void {
		if (event.key !== 'Enter' || !(event.target instanceof HTMLInputElement)) return;
		event.preventDefault();
		event.target.blur();
	}

	const words = (note: string): string => (note ? `${note}\n\n${asBlock(written)}` : asBlock(written));

	async function send(channelId: string, note: string): Promise<void> {
		const type = $channels.find((channel) => channel.id === channelId)?.type;
		if (type === 'wiki') return intoWiki(channelId, note);
		if (type === 'forum') {
			const forum = createForumWorkspace();
			try {
				await forum.loadThreads(channelId);
				return finish(channelId, !!(await forum.createThread(channelId, words(note), title)), get(forum.forumErrorStore));
			} finally {
				forum.dispose();
			}
		}
		const text = filterOutgoing(words(note));
		if (text === null) return;
		if (!(await enterToWrite(channelId))) return finish(channelId, false, $_('channel_picker.not_opened'));
		const result = await sendMessage(channelId, text);
		// Kept open, as for every failure. Why, has been said already.
		if (result.ok === false && result.told) return;
		finish(channelId, result.ok);
	}

	/** Nobody's page is changed without asking: a map with the same name is a question, not an answer. */
	async function intoWiki(channelId: string, note: string, over?: WikiPage | 'new'): Promise<void> {
		const wiki = createWikiWorkspace();
		busy = true;
		try {
			await wiki.loadWiki(channelId);
			// Without the list nobody knows whether the map is there already.
			const trouble = get(wiki.wikiErrorStore);
			if (trouble) return finish(channelId, false, trouble);
			const pages = get(wiki.wikiPagesStore);
			if (!over) {
				const page = pages.find((one) => flowNamed(one.body, name.trim()));
				if (page) {
					old = { channelId, note, page };
					return;
				}
			}
			if (over && over !== 'new') {
				// As it is now, not as it was when the question came up.
				const page = pages.find((one) => one.pageId === over.pageId);
				const spot = page && flowNamed(page.body, name.trim());
				const body = page && spot ? overFlow(page.body, spot, words(note)) : '';
				return finish(channelId, !!body && !!(await wiki.updateWikiPage(channelId, page!.pageId, { expectedUpdatedAtMicros: page!.updatedAtMicros, title: page!.title, body })), get(wiki.wikiErrorStore));
			}
			finish(channelId, !!(await wiki.createWikiPage(channelId, { title, body: words(note) })), get(wiki.wikiErrorStore));
		} finally {
			busy = false;
			wiki.dispose();
		}
	}

	function finish(channelId: string, sent: boolean, why?: string | null): void {
		// Kept open on a failure, so nothing is lost.
		if (!sent) return showToast(why || $_('channel_picker.not_sent'), 'error');
		const channel = $channels.find((one) => one.id === channelId);
		// Somebody who went back may have written on since then: what stands behind this window stays open.
		if (!gone) {
			onclose();
			onsent?.();
		}
		toast($_('flow.sent', { values: { room: channel ? roomName(channel, $currentUser, $userLookup) : '' } }), { action: $_('flow.go_there'), onAction: () => openChannel(channelId) });
	}
</script>

<ChannelPickerDialog
	title={$_('flow.send')}
	action={$_('flow.send_now')}
	note
	short
	focusSearch={false}
	ready={!tooLong}
	takes={(type, role) => !NOWHERE.has(type ?? '') && !composerPostingBlocked(type, role)}
	onpick={send}
	{onclose}
>
	{#snippet preview()}
		<input class="w-field" bind:value={name} maxlength="120" placeholder={$_('flow.name')} aria-label={$_('flow.name')} />
		<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
		<div class="preview" tabindex="0" role="group" aria-label={$_('flow.see')} onkeydown={enter}><FlowStage {run} mode="card" titled={false} /></div>
		{#if mistakes.length}<p class="left-out">{$_('flow.mistakes', { values: { n: mistakes.length } })}: {$_(`flow.mistake_${worst.why}`, { values: { what: worst.what } })}</p>{/if}
	{/snippet}
</ChannelPickerDialog>
<!-- On top of it, so that going back loses neither the words nor the channel. -->
{#if old}
	<BaseModal isOpen onClose={() => (old = null)} size="sm" title={$_('flow.there_already')} closeLabel={$_('flow.close')} padded>
		<p class="ask">{$_('flow.there_already_text', { values: { name: name.trim(), page: old.page.title } })}</p>
		<footer class="w-dialog__foot" slot="footer">
			<button type="button" class="w-btn" disabled={busy} onclick={() => old && intoWiki(old.channelId, old.note, 'new')}>{$_('flow.new_page')}</button>
			<button type="button" class="w-btn w-btn--primary" disabled={busy} onclick={() => old && intoWiki(old.channelId, old.note, old.page)}>{$_('flow.replace_it')}</button>
		</footer>
	</BaseModal>
{/if}

<style>
	.preview {
		flex: none;
		max-height: min(240px, 27vh);
		overflow-y: auto;
		border-radius: var(--radius-lg);
	}
	.preview:focus-visible {
		outline: 2px solid var(--w-accent);
	}
	.left-out {
		margin: 0;
		color: var(--w-warn);
		font: var(--w-t-small);
	}
	.ask {
		margin: 0 0 16px;
		font: var(--w-t-ui);
		overflow-wrap: anywhere;
	}
</style>
