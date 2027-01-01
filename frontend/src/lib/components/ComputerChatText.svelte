<!--
	One T3 Code chat of the signed-in person's computer, to read and, where the person allowed it on
	that computer, to write into. Words from outside are put on the page as plain text: no markup, no
	link of theirs, nothing that loads.
-->
<script lang="ts">
	import { tick, untrack } from 'svelte';
	import { _, currentLocale } from '$lib/i18n';
	import { limitName } from '$lib/aiLimits';
	import { answered, onTheWay, REASONS, type ChatMessage, type WrittenWords } from '$lib/computerChats';
	import { askEarlier, computerData, computerDrafts, computerPutAway, computerSaid, giveAgain, openComputerChat, putAway, writeToComputer } from '$lib/computerChatsLive';
	import { layoutStore } from '$lib/layoutStore';
	import ComputerChatAsks from './ComputerChatAsks.svelte';
	import Icon from './ui/Icon.svelte';

	let { chatKey }: { chatKey: string } = $props();
	const chat = $derived($computerData.list.chats.find((row) => row.key === chatKey) ?? null);
	const text = $derived($computerData.text?.key === chatKey ? $computerData.text : null);
	const words = $derived(onTheWay(text?.words ?? [], $computerSaid[chatKey] ?? [], $computerPutAway));
	const draft = $derived($computerDrafts[chatKey] ?? '');
	const MOST = 20_000;
	let box: HTMLTextAreaElement | undefined = $state();
	let scroller: HTMLElement | undefined = $state();
	let atEnd = true;
	let first: number | undefined, height = 0, wasTop = 0;

	// Stays at the end while the person is there, and in its place when earlier words come on top.
	$effect.pre(() => { void text; untrack(() => { if (scroller) { height = scroller.scrollHeight; wasTop = scroller.scrollTop; } }); });
	$effect(() => {
		const start = text?.messages[0]?.position;
		void text?.question;
		void words.length;
		void text?.growing;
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
	const ai = $derived(limitName(chat?.by ?? '') || 'AI');
	const who = (message: ChatMessage) => message.who === 'person' ? $_('computer_chats.you') : message.who === 'other' ? $_('computer_chats.someone') : ai;
	const mine = (message: ChatMessage) => text?.mine.includes(message.position) === true;
	const became = ({ stage, why }: WrittenWords) => stage !== 'refused' ? $_(`computer_chats.words_${stage}`)
		: why && !REASONS.includes(why) ? $_('computer_chats.why_other', { values: { text: why } }) : $_(`computer_chats.why_${why ?? 'away'}`);
	/** T3 Code does not list an answer among the messages. What came after it stands below it. */
	const isBefore = (one: WrittenWords, message: ChatMessage) => !!one.form && one.stage === 'sent' && message.atMillis > one.atMillis;
	const write = (value: string) => computerDrafts.update((all) => ({ ...all, [chatKey]: value }));
	function send(): void {
		if (!draft.trim()) return;
		atEnd = true;
		writeToComputer(chatKey, draft.trim());
		write('');
		box?.focus();
	}
	function again(one: WrittenWords): void {
		if (one.stage === 'lost') return giveAgain(chatKey, one);
		putAway(chatKey, one, true);
		void tick().then(() => box?.focus());
	}
	/** On a phone Enter is a new line, as its keyboard shows it. */
	function key(event: KeyboardEvent): void {
		if (event.key !== 'Enter' || event.shiftKey || event.isComposing || window.matchMedia('(pointer: coarse)').matches) return;
		event.preventDefault();
		send();
	}
	const at = (millis: number) => {
		if (!millis) return '';
		const date = new Date(millis), today = date.toDateString() === new Date().toDateString();
		return date.toLocaleString($currentLocale || undefined, { ...(today ? {} : { month: 'short', day: 'numeric' }), hour: '2-digit', minute: '2-digit' });
	};
</script>

{#snippet written(one: WrittenWords)}
	<article data-who="person" data-words={one.stage}>
		<p class="who"><b>{$_('computer_chats.you_here')}</b> <time>{at(one.atMillis)}</time></p>
		<p class="words">{one.text}</p>
		<p class="note" class:bad={['lost', 'refused', 'unsure'].includes(one.stage)} role="status">{became(one)}</p>
		{#if ['lost', 'refused', 'unsure'].includes(one.stage)}
			<p class="ways">
				{#if one.stage === 'lost' || (!one.form && (one.stage !== 'refused' || text?.may))}<button type="button" class="w-btn w-btn--sm" onclick={() => again(one)}>{$_(one.stage === 'lost' ? 'computer_chats.again' : 'computer_chats.back_to_box')}</button>{/if}
				<button type="button" class="w-btn w-btn--sm" onclick={() => putAway(chatKey, one, false)}>{$_('computer_chats.put_away')}</button>
			</p>
		{/if}
	</article>
{/snippet}

<section class="computer-text" aria-labelledby="computer-text-title">
	<header>
		<div class="top">
			<button type="button" class="w-ibtn back" onclick={back} aria-label={$_('computer_chats.back_list')}><Icon name="chevLeft" size={18} /></button>
			<h2 id="computer-text-title">{chat?.title ?? $_('computer_chats.title')}</h2>
		</div>
		{#if chat}
			<div class="about">
				<span class="doing">{$_(`computer_chats.doing_${text?.growing?.doing ? 'working' : chat.doing}`)} · {chat.project}{chat.machine ? ` · ${$_('computer_chats.on_machine', { values: { name: chat.machine } })}` : ''} · {chat.model}</span>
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
				{#each text.messages as message, n (message.position)}
					{#each words.filter((one) => isBefore(one, message) && !(n && isBefore(one, text.messages[n - 1]))) as one (one.own)}{@render written(one)}{/each}
					<article data-who={mine(message) ? 'person' : message.who}>
						<p class="who"><b>{mine(message) ? $_('computer_chats.you_here') : who(message)}</b> <time>{at(message.atMillis)}</time></p>
						<p class="words">{message.text}</p>
						{#if message.cut}<p class="note">{$_('computer_chats.cut')}</p>{/if}
					</article>
				{:else}
					{#if !text.growing}<p class="note">{$_('computer_chats.no_words')}</p>{/if}
				{/each}
				<!-- Not read out while it grows: the whole message is. -->
				{#if text.growing?.text}
					<article data-who="ai" data-growing>
						<p class="who"><b>{ai}</b></p>
						<p class="words">{text.growing.text}</p>
					</article>
				{/if}
				{#if text.growing?.doing && $computerData.state === 'connected'}<p class="note now"><span aria-hidden="true"></span>{$_(`computer_chats.now_${text.growing.doing}`)}</p>{/if}
				{#each words.filter((one) => !text.messages.some((message) => isBefore(one, message))) as one (one.own)}{@render written(one)}{/each}
				{#if text.question}
					<div class="asks" role="group" aria-label={$_('computer_chats.asks')}>
						<p class="who"><b>{$_('computer_chats.asks')}</b></p>
						{#if text.form && text.may && $computerData.state === 'connected' && !answered(text.form, words)}
							{#key text.form.id}<ComputerChatAsks {chatKey} form={text.form} sent={() => { atEnd = true; }} />{/key}
						{:else}
							<p class="words">{asks(text.question)}</p>
							{#if !text.form || !answered(text.form, words)}<p class="note">{$_('computer_chats.answer_t3')}</p>{/if}
						{/if}
					</div>
				{/if}
			{/if}
			{#if text?.loaded && $computerData.state !== 'connected'}<p class="note" role="status">{$_(`computer_chats.${$computerData.state}_title`)}</p>{/if}
			{#if text?.trouble}<p class="note" role="status">{$_(text.trouble === 'refused' ? 'computer_chats.trouble_refused' : 'computer_chats.trouble_no_answer')}</p>{/if}
		</div>
	</div>

	{#if text?.may && !text.question && $computerData.state === 'connected'}
		<form onsubmit={(event) => { event.preventDefault(); send(); }}>
			<textarea class="w-field" bind:this={box} value={draft} oninput={(event) => write(event.currentTarget.value)} onkeydown={key} rows="2" maxlength={MOST} placeholder={$_('computer_chats.write')} aria-label={$_('computer_chats.write')}></textarea>
			<button type="submit" class="w-btn w-btn--primary" disabled={!draft.trim()}>{$_('computer_chats.send')}</button>
		</form>
	{/if}
	<footer>
		{#if text?.loaded && !text.may}<p>{$_('computer_chats.read_only')}</p>{/if}
		<p><b>{$_('computer_chats.readable')}</b> {$_(text?.may ? 'computer_chats.readable_write' : 'computer_chats.readable_rest')}</p>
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
	.now { display: flex; align-items: center; gap: 8px; }
	.now span { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--w-accent); animation: now 1.4s ease-in-out infinite; }
	@keyframes now { 50% { opacity: 0.25; } }
	@media (prefers-reduced-motion: reduce) { .now span { animation: none; } }
	.earlier { justify-self: start; }
	.asks { padding: 14px 16px; border: var(--w-bw) solid var(--w-line-strong); border-radius: var(--radius-md); }
	.asks .note { margin-top: 8px; }
	.note.bad { color: var(--w-danger); }
	.ways { display: flex; flex-wrap: wrap; gap: 8px; margin: 8px 0 0; }
	form { display: flex; flex: none; align-items: flex-end; gap: 8px; padding: 12px var(--w-gutter); border-top: var(--w-bw) solid var(--w-line); }
	textarea { flex: 1 1 auto; box-sizing: border-box; min-width: 0; max-width: 760px; min-height: 64px; max-height: 40vh; padding: 10px 12px; resize: vertical; field-sizing: content; font: inherit; line-height: 1.5; }
	form + footer { border-top: 0; padding-top: 0; }
	footer { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 2px 16px; flex: none; padding: 10px var(--w-gutter); border-top: var(--w-bw) solid var(--w-line); color: var(--w-mute); font: var(--w-t-small); }
	footer p { margin: 0; }
	footer b { color: var(--w-danger); font-weight: 600; }
	/* The list is not beside it: this is the way back. */
	@container center-dm (max-width: 720px) {
		header, .column, form, footer { padding-inline: 16px; }
		.back { display: inline-grid; }
	}
	@media (pointer: coarse) { .about { min-height: 48px; } .about a, .earlier, .ways button, form button { min-height: 40px; } textarea { font-size: 16px; } }
</style>
