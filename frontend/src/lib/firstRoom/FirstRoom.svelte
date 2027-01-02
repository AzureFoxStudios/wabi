<script module lang="ts">
	/** What stands below the field: the app is coming, or what somebody can do so that it comes. */
	export type Foot = 'loading' | 'open' | 'send-first';
</script>

<script lang="ts">
	// The room a new person writes in while the app loads behind it. open.ts puts it over the page and takes
	// it away again; talk.ts reads and sends.
	import { onMount, tick } from 'svelte';
	import type { Readable } from 'svelte/store';
	import { _, currentLocale, dateLocaleFor } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { privacyWords, retentionChipVisible, retentionLabel, retentionTitle } from '$lib/privacy/privacyState';
	import type { Talk } from './talk';

	interface Props {
		place: string; room: string; talk: Talk;
		/** How long the room keeps what is written there. */
		kept?: string;
		/** How much of the app has arrived, 0 to 1. */
		arrived: Readable<number>;
		/** What is in the field and when somebody last typed there, for the app that takes over. */
		field: { text: string; typed: number; composing: boolean; focused: boolean;
			/** Words that were not sent are back in it, and nobody has touched them yet. */
			refused: boolean };
		foot: Readable<Foot>;
		/** They want the app now, whatever it shows. */
		open: () => void;
	}
	let { place, room, kept, talk, arrived, field, foot, open }: Props = $props();
	const { lines, read, refused } = talk;

	let text = $state(''), lost = $state(false);
	let list = $state<HTMLElement>(), input = $state<HTMLTextAreaElement>(), frame = $state<HTMLElement>(), heading = $state<HTMLElement>();
	/** The same words as below the field of the app: only private chats can be anything else. */
	const reads = $derived(privacyWords('server-readable', { surface: 'phone', t: $_ }));
	const clock = $derived(new Intl.DateTimeFormat(dateLocaleFor($currentLocale, navigator.languages), { hour: '2-digit', minute: '2-digit' }));

	$effect(() => { field.text = text; });
	// Words the server did not take go back to where they were written.
	$effect(() => {
		if (!$refused || $refused.text === '') return;
		const back = $refused.text;
		refusal = $refused.reason;
		field.refused = true;
		talk.takenBack();
		text = text.trim() ? `${back}\n${text}` : back;
		void fit();
	});
	let refusal = $state('');
	/** What is there already is not read out loud, only what comes after. */
	let listening = $state(false);
	$effect(() => { if ($read) setTimeout(() => { listening = true; }, 1000); });

	/** Whoever reads the newest message stays at the newest one. */
	let atEnd = true;
	$effect(() => { void $lines; if (atEnd) void tick().then(() => list?.scrollTo({ top: list.scrollHeight })); });
	async function fit() {
		await tick();
		if (!input) return;
		input.style.height = 'auto';
		input.style.height = `${Math.min(input.scrollHeight, innerHeight * 0.4)}px`;
	}
	function send() {
		const words = text.trim();
		if (!words) return;
		refusal = '';
		field.refused = false;
		text = '';
		atEnd = true;
		talk.send(words);
		void fit();
		input?.focus();
	}
	function key(event: KeyboardEvent) {
		if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
		event.preventDefault();
		send();
	}

	onMount(() => {
		let timer: ReturnType<typeof setTimeout>, gone = false;
		const again = async () => {
			if (!document.hidden) await talk.look().then(() => { lost = false; }, () => { lost = true; });
			if (!gone) timer = setTimeout(again, 6000);
		};
		void again();
		// A keyboard covers the page on an iPhone instead of making it smaller.
		const view = window.visualViewport;
		const sized = () => {
			if (!view || !frame || view.scale > 1.01) return; // somebody looks closer with two fingers
			frame.style.height = `${view.height}px`;
			frame.style.top = `${view.offsetTop}px`;
		};
		view?.addEventListener('resize', sized);
		view?.addEventListener('scroll', sized);
		sized();
		// On a phone the keyboard would jump up, so the name of the room gets it: whoever listens hears where they are.
		if (matchMedia('(pointer: fine)').matches) input?.focus();
		else heading?.focus({ preventScroll: true });
		return () => { gone = true; clearTimeout(timer); view?.removeEventListener('resize', sized); view?.removeEventListener('scroll', sized); };
	});
</script>

<section class="first-room" aria-label={room} bind:this={frame}>
	<header><p>{place}</p><h1 tabindex="-1" bind:this={heading}>{room}</h1></header>
	<div class="first-room__list" role="log" aria-live={listening ? 'polite' : 'off'} aria-label={$_('first_room.messages')} tabindex="-1" bind:this={list}
		onscroll={() => { if (list) atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 40; }}>
		{#if !$lines.length}<p class="first-room__quiet">{$_($read ? 'first_room.say_hello' : lost ? 'first_room.no_answer' : 'first_room.reading')}</p>{/if}
		{#each $lines as line (line.key)}
			<article class:waiting={line.waiting}>
				<p class="first-room__who"><b>{line.name}</b> <time datetime={new Date(line.at).toISOString()}>{clock.format(line.at)}</time></p>
				{#if line.text}<p class="first-room__words">{line.text}</p>{/if}
				{#if line.instead}<p class="first-room__instead">{$_(`first_room.${line.instead}`)}</p>{/if}
				{#if line.waiting && line.waiting !== 'sending'}<p class="first-room__instead" role="status">{$_(`first_room.${line.waiting}`)}</p>{/if}
			</article>
		{/each}
	</div>
	<form onsubmit={(event) => { event.preventDefault(); send(); }}>
		{#if refusal}<p class="first-room__refused" role="alert"><Icon name="alert" size={14} />{$_('first_room.refused', { values: { reason: refusal } })}</p>{/if}
		<div class="first-room__field">
			<textarea class="first-room__input" rows="1" bind:this={input} bind:value={text} placeholder={$_('first_room.field', { values: { room } })} aria-label={$_('first_room.field', { values: { room } })}
				maxlength={20000} enterkeyhint="send" autocapitalize="sentences" onkeydown={key}
				oninput={() => { field.typed = Date.now(); field.refused = false; void fit(); }}
				oncompositionstart={() => { field.composing = true; }} oncompositionend={() => { field.composing = false; }}
				onfocus={() => { field.focused = true; }} onblur={() => { field.focused = false; }}></textarea>
			<button class="w-ibtn" aria-label={$_('first_room.send')} disabled={!text.trim()}><Icon name="send" /></button>
		</div>
		<p class="first-room__reads"><Icon name={reads.glyph} size={14} /><b>{reads.word}</b> <span>{reads.sentence}</span>
			{#if retentionChipVisible(kept)}<span title={retentionTitle(kept, $_)}>{retentionLabel(kept, $_)}</span>{/if}</p>
	</form>
	<footer>
		{#if $foot === 'open'}<button type="button" class="w-btn w-btn--sm" onclick={open}>{$_('first_room.open')}</button>
		{:else if $foot === 'send-first'}<p role="status">{$_('first_room.send_first')}</p>
		{:else}<p>{$_('first_room.rest')}</p>
			<div class="first-room__arrived" role="progressbar" aria-label={$_('first_room.rest')} aria-valuemin="0" aria-valuemax="100" aria-valuenow={Math.round($arrived * 100)}><span style:width="{Math.max(4, $arrived * 100)}%"></span></div>{/if}
	</footer>
</section>

<style>
	.first-room {
		position: fixed; inset: 0 0 auto; z-index: 20000; height: 100dvh;
		display: grid; grid-template: auto minmax(0, 1fr) auto auto / minmax(0, 1fr);
		background: var(--w-bg); color: var(--w-text); font: var(--w-t-ui);
	}
	.first-room > * { box-sizing: border-box; width: min(100%, 720px); margin-inline: auto; padding-inline: 16px; }
	header { padding-block: 10px 9px; border-bottom: var(--w-bw) solid var(--w-line); }
	header p { margin: 0; color: var(--w-mute); font: var(--w-t-small); }
	h1 { margin: 0; overflow: hidden; outline: none; font: var(--w-t-title); text-overflow: ellipsis; white-space: nowrap; }
	.first-room__list { overflow-y: auto; overscroll-behavior: contain; padding-block: 12px; outline: none; }
	.first-room__quiet, .first-room__instead { margin: 0; color: var(--w-mute); font: var(--w-t-small); }
	article { margin-bottom: 14px; }
	article.waiting .first-room__words { color: var(--w-mute); }
	.first-room__who { margin: 0; }
	.first-room__who b { font-weight: 600; }
	time { margin-inline-start: 6px; color: var(--w-faint); font: var(--w-t-micro); }
	.first-room__words { margin: 0; font: var(--w-t-chat); overflow-wrap: anywhere; white-space: pre-wrap; }
	form { padding-block: 0 6px; }
	.first-room__refused { display: flex; gap: 6px; align-items: start; margin: 0 0 8px; font: var(--w-t-small); }
	.first-room__field {
		display: flex; align-items: center; gap: 2px; padding: 6px 6px 6px 16px;
		border: var(--w-bw) solid var(--w-line-strong); border-radius: var(--radius-lg, 12px); background: var(--w-lift);
	}
	.first-room__field:focus-within { border-color: var(--w-accent); box-shadow: var(--w-ring); }
	/* 16px or an iPhone zooms in on the field. */
	textarea {
		flex: 1; min-width: 0; min-height: 34px; padding: 5px 8px 5px 0; border: 0; outline: none; resize: none;
		background: transparent; color: inherit; font: var(--w-t-chat); font-size: max(16px, calc(15px * var(--w-fs, 1)));
	}
	.first-room__reads { display: flex; flex-wrap: wrap; gap: 2px 6px; align-items: center; margin: 7px 0 0; color: var(--w-faint); font: var(--w-t-caption); }
	.first-room__reads :global(svg) { color: var(--w-seal); }
	.first-room__reads b { color: var(--w-mute); font-weight: 600; }
	textarea::placeholder { color: var(--w-faint); }
	/* As high as the app's navigation on a phone, so the field stays where it is when the app comes. */
	footer { display: grid; align-content: center; gap: 8px; min-height: 58px; padding-bottom: max(14px, env(safe-area-inset-bottom, 0px)); color: var(--w-mute); font: var(--w-t-small); }
	footer p { margin: 0; }
	.first-room__arrived { height: 2px; background: var(--w-line); }
	.first-room__arrived span { display: block; height: 100%; background: var(--w-accent); transition: width var(--w-dur-3) var(--w-ease); }
</style>
