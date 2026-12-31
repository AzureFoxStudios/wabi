<!--
	One T3 Code chat of the signed-in person's computer, to read. Words from outside are put on the
	page as plain text: no markup, no link of theirs, nothing that loads.
-->
<script lang="ts">
	import { tick, untrack } from 'svelte';
	import { _, currentLocale } from '$lib/i18n';
	import { limitName } from '$lib/aiLimits';
	import type { ChatMessage } from '$lib/computerChats';
	import { askEarlier, computerData, openComputerChat } from '$lib/computerChatsLive';
	import { layoutStore } from '$lib/layoutStore';
	import Icon from './ui/Icon.svelte';

	let { chatKey }: { chatKey: string } = $props();
	const chat = $derived($computerData.list.chats.find((row) => row.key === chatKey) ?? null);
	const text = $derived($computerData.text?.key === chatKey ? $computerData.text : null);
	let scroller: HTMLElement | undefined = $state();
	let atEnd = true;
	let first: number | undefined, height = 0, wasTop = 0;

	// Stays at the end while the person is there, and in its place when earlier words come on top.
	$effect.pre(() => { void text; untrack(() => { if (scroller) { height = scroller.scrollHeight; wasTop = scroller.scrollTop; } }); });
	$effect(() => {
		const start = text?.messages[0]?.position;
		void text?.question;
		untrack(() => {
			const older = first !== undefined && start !== undefined && start < first;
			first = start;
			void tick().then(() => {
				if (!scroller) return;
				if (older) scroller.scrollTop = wasTop + scroller.scrollHeight - height;
				else if (atEnd) scroller.scrollTop = scroller.scrollHeight;
			});
		});
	});
	/** What the computer says in a word of its own, in the person's language. */
	const asks = (words: string) => words === '?permission' || words === '?elsewhere' ? $_(`computer_chats.asks_${words.slice(1)}`) : words;
	/** On a phone the chat has a step of its own in the history. The button takes that step back too. */
	const back = () => { if ($layoutStore.isMobile && history.state?.wabiMobileSurface === 'computer-chat') history.back(); else openComputerChat(null); };
	const who = (message: ChatMessage) => message.who === 'person' ? $_('computer_chats.you') : message.who === 'other' ? $_('computer_chats.someone') : limitName(chat?.by ?? '') || 'AI';
	const at = (millis: number) => {
		if (!millis) return '';
		const date = new Date(millis), today = date.toDateString() === new Date().toDateString();
		return date.toLocaleString($currentLocale || undefined, { ...(today ? {} : { month: 'short', day: 'numeric' }), hour: '2-digit', minute: '2-digit' });
	};
</script>

<section class="computer-text" aria-labelledby="computer-text-title">
	<header>
		<div class="top">
			<button type="button" class="w-ibtn back" onclick={back} aria-label={$_('computer_chats.back_list')}><Icon name="chevLeft" size={18} /></button>
			<h2 id="computer-text-title">{chat?.title ?? $_('computer_chats.title')}</h2>
		</div>
		{#if chat}
			<div class="about">
				<span class="doing">{$_(`computer_chats.doing_${chat.doing}`)} · {chat.project}{chat.machine ? ` · ${$_('computer_chats.on_machine', { values: { name: chat.machine } })}` : ''} · {chat.model}</span>
				<a class="w-btn w-btn--sm" href={chat.link} target="_blank" rel="noopener noreferrer">{$_('computer_chats.open_t3')}<Icon name="externalLink" size={14} /></a>
			</div>
		{/if}
	</header>

	<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
	<div class="scroll" bind:this={scroller} tabindex="0" role="region" aria-labelledby="computer-text-title" onscroll={() => { if (scroller) atEnd = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60; }}>
		<div class="column">
			{#if text?.gone}
				<p class="note">{$_('computer_chats.gone')}</p>
			{:else if !text?.loaded}
				{#if !text?.trouble}<p class="note" role="status">{$_($computerData.state === 'connected' || $computerData.list.id === null && $computerData.state === 'away' ? 'computer_chats.loading' : `computer_chats.${$computerData.state}_title`)}</p>{/if}
			{:else}
				{#if text.earlier && text.full}
					<p class="note">{$_('computer_chats.earlier_t3')}</p>
				{:else if text.earlier}
					<button type="button" class="w-btn w-btn--sm earlier" disabled={text.loadingEarlier} onclick={askEarlier}>{$_(text.loadingEarlier ? 'computer_chats.loading_earlier' : 'computer_chats.earlier')}</button>
				{/if}
				{#each text.messages as message (message.position)}
					<article data-who={message.who}>
						<p class="who"><b>{who(message)}</b> <time>{at(message.atMillis)}</time></p>
						<p class="words">{message.text}</p>
						{#if message.cut}<p class="note">{$_('computer_chats.cut')}</p>{/if}
					</article>
				{:else}
					<p class="note">{$_('computer_chats.no_words')}</p>
				{/each}
				{#if text.question}
					<div class="asks" role="note">
						<p class="who"><b>{$_('computer_chats.asks')}</b></p>
						<p class="words">{asks(text.question)}</p>
						<p class="note">{$_('computer_chats.answer_t3')}</p>
					</div>
				{/if}
			{/if}
			{#if text?.loaded && $computerData.state !== 'connected'}<p class="note" role="status">{$_(`computer_chats.${$computerData.state}_title`)}</p>{/if}
			{#if text?.trouble}<p class="note" role="status">{$_(text.trouble === 'refused' ? 'computer_chats.trouble_refused' : 'computer_chats.trouble_no_answer')}</p>{/if}
		</div>
	</div>

	<footer>
		<p>{$_('computer_chats.read_only')}</p>
		<p><b>{$_('computer_chats.readable')}</b> {$_('computer_chats.readable_rest')}</p>
	</footer>
</section>

<style>
	.computer-text { display: flex; flex-direction: column; height: 100%; min-height: 0; background: var(--w-bg); color: var(--w-text); font: var(--w-t-ui); }
	header { flex: none; box-sizing: border-box; min-height: var(--w-mast); padding: 0 var(--w-gutter); border-bottom: var(--w-bw) solid var(--w-line); }
	.top, .about { display: flex; align-items: center; gap: 8px; min-width: 0; }
	.top { height: var(--w-head-a); }
	h2 { min-width: 0; margin: 0; overflow: hidden; font: var(--w-t-title); white-space: nowrap; text-overflow: ellipsis; }
	.back { display: none; }
	.about { min-height: 32px; justify-content: space-between; }
	.doing { min-width: 0; overflow: hidden; color: var(--w-mute); font: var(--w-t-small); white-space: nowrap; text-overflow: ellipsis; }
	.about a { flex: none; text-decoration: none; }
	.scroll { flex: 1 1 auto; min-height: 0; overflow: hidden auto; }
	.scroll:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	.column { display: grid; gap: 20px; max-width: 760px; padding: 20px var(--w-gutter); }
	.column > * { min-width: 0; }
	.who, .words, .note { margin: 0; }
	.who { margin-bottom: 4px; }
	time { color: var(--w-mute); font: var(--w-t-micro); font-variant-numeric: tabular-nums; }
	.words { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.55; }
	.note { color: var(--w-mute); font: var(--w-t-small); }
	.earlier { justify-self: start; }
	.asks { padding: 14px 16px; border: var(--w-bw) solid var(--w-line-strong); border-radius: var(--radius-md); }
	.asks .note { margin-top: 8px; }
	footer { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 2px 16px; flex: none; padding: 10px var(--w-gutter); border-top: var(--w-bw) solid var(--w-line); color: var(--w-mute); font: var(--w-t-small); }
	footer p { margin: 0; }
	footer b { color: var(--w-danger); font-weight: 600; }
	/* The list is not beside it: this is the way back. */
	@container center-dm (max-width: 720px) {
		header, .column, footer { padding-inline: 16px; }
		.back { display: inline-grid; }
	}
	@media (pointer: coarse) { .about { min-height: 48px; } .about a, .earlier { min-height: 40px; } }
</style>
