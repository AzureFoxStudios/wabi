<!-- A map into any channel: a message, a new post, or a wiki page. -->
<script lang="ts">
	import { get } from 'svelte/store';
	import { untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { openChannel } from '$lib/channelNavigation';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import ChannelPickerDialog from '$lib/components/ChannelPickerDialog.svelte';
	import { composerPostingBlocked } from '$lib/components/chat/composerPrivacy';
	import { createForumWorkspace } from '$lib/forumStore';
	import { prefersReducedMotion } from '$lib/motion/reducedMotion';
	import { channels, currentUser, getDMOtherUser, sendMessage, userLookup } from '$lib/socket';
	import type { Channel } from '$lib/socket-types';
	import { showToast, toast } from '$lib/toast';
	import { createWikiWorkspace, type WikiPage } from '$lib/wikiStore';
	import { asBlock, flowNamed, sketchOf, withTitle } from './fences';
	import FlowStage from './FlowStage.svelte';
	import { FlowRun } from './run.svelte';
	import { readFlowText } from './text';

	let { source, onsent, onclose }: { source: string; onsent?: () => void; onclose: () => void } = $props();

	/** Rooms with no place for a text. */
	const NOWHERE = new Set(['gallery', 'voice', 'reception', 'category', 'planning', 'lore']);
	const calm = prefersReducedMotion() || document.documentElement.dataset.motion === 'reduce';
	const run = untrack(() => new FlowRun(readFlowText(source).doc, calm));
	let name = $state(untrack(() => sketchOf(source).title));
	/** The wiki page that has a map with this name already. */
	let old = $state.raw<{ channelId: string; note: string; page: WikiPage } | null>(null);
	let busy = $state(false);

	const written = $derived(withTitle(source, name));
	const title = $derived(name.trim() || sketchOf(source).way.slice(0, 3).join(' → ') || $_('flow.map'));

	$effect(() => {
		run.see(true, true);
		return () => run.see(false);
	});
	$effect(() => (run.playing ? run.play() : undefined));

	const nameOf = (channel: Channel): string => (channel.type === 'dm' ? getDMOtherUser(channel, $currentUser, $userLookup)?.username || channel.name : channel.name);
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
		finish(channelId, (await sendMessage(channelId, words(note))).ok);
	}

	/** Nobody's page is changed without asking: a map with the same name is a question, not an answer. */
	async function intoWiki(channelId: string, note: string, over?: WikiPage | 'new'): Promise<void> {
		const wiki = createWikiWorkspace();
		busy = true;
		try {
			await wiki.loadWiki(channelId);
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
				const body = page && spot ? page.body.slice(0, spot.from) + words(note) + page.body.slice(spot.to) : '';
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
		onclose();
		onsent?.();
		toast($_('flow.sent', { values: { room: channel ? nameOf(channel) : '' } }), { action: $_('flow.go_there'), onAction: () => openChannel(channelId) });
	}
</script>

{#if old}
	<BaseModal isOpen onClose={() => (old = null)} size="sm" title={$_('flow.there_already')} closeLabel={$_('flow.close')} padded>
		<p class="ask">{$_('flow.there_already_text', { values: { name: name.trim(), page: old.page.title } })}</p>
		<footer class="w-dialog__foot" slot="footer">
			<button type="button" class="w-btn" disabled={busy} onclick={() => old && intoWiki(old.channelId, old.note, 'new')}>{$_('flow.new_page')}</button>
			<button type="button" class="w-btn w-btn--primary" disabled={busy} onclick={() => old && intoWiki(old.channelId, old.note, old.page)}>{$_('flow.replace_it')}</button>
		</footer>
	</BaseModal>
{:else}
	<ChannelPickerDialog
		title={$_('flow.send')}
		action={$_('flow.send_now')}
		note
		{nameOf}
		focusSearch={false}
		takes={(type) => !NOWHERE.has(type ?? '')}
		fits={(channel) => !composerPostingBlocked(channel.type, $currentUser?.highestRole)}
		onpick={send}
		{onclose}
	>
		{#snippet preview()}
			<input class="w-field" bind:value={name} maxlength="120" placeholder={$_('flow.name')} aria-label={$_('flow.name')} />
			<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
			<div class="preview" tabindex="0" role="group" aria-label={$_('flow.see')}><FlowStage {run} mode="card" titled={false} /></div>
		{/snippet}
	</ChannelPickerDialog>
{/if}

<style>
	.preview {
		flex: none;
		max-height: min(300px, 34vh);
		overflow-y: auto;
		border-radius: var(--radius-lg);
	}
	.preview:focus-visible {
		outline: 2px solid var(--w-accent);
	}
	.ask {
		margin: 0 0 16px;
		font: var(--w-t-ui);
		overflow-wrap: anywhere;
	}
</style>
