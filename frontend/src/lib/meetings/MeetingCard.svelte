<!-- One meeting: what for, when in the reader's own clock, where, and who comes. Between the messages, and behind the line on top of the room. -->
<script lang="ts">
	import { _, currentLocale } from '$lib/i18n';
	import { channels } from '$lib/socket';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Menu from '$lib/components/ui/Menu.svelte';
	import ContextMenu from '$lib/components/context-menu/ContextMenu.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import Select from '$lib/components/ui/Select.svelte';
	import { askAndThrowAway, copyAsText, keepFor, menuOf, saveAsFile } from './actions';
	import { hopIn } from './join';
	import { connected } from '$lib/socketConnectionState';
	import { meetingBook, press } from './book';
	import { answerOf, endOf, goneAt, isNow, isOver, keepLabelOf, whenOf, DAY, MINUTE, type Coming, type Meeting } from './meeting';
	import { goneWords, keepChoices } from './keepWords';
	import { nameOfPerson } from './names';
	import { now } from './now';

	let { meeting, me, onchange }: { meeting: Meeting; me: number | null; onchange: () => void } = $props();
	const id = $props.id();
	/** More names than this end in "and 9 more", and a press shows them. */
	const NAMES = 12;
	let everyName = $state(false);

	const when = $derived(whenOf(meeting, $now, $currentLocale ?? undefined));
	const over = $derived(isOver(meeting, $now));
	const cancelled = $derived(meeting.state === 'cancelled');
	const mine = $derived(answerOf(meeting, me));
	const voice = $derived($channels.find((channel) => channel.id === meeting.voiceChannelId));
	const begins = $derived(isNow(meeting, $now));
	/** Half an hour before is early enough to know that one is late. */
	const mayBeLate = $derived(mine?.coming === 'yes' && meeting.startsAtMillis - $now <= 30 * MINUTE);
	const pressed = $derived($meetingBook.pressed[meeting.meetingId]);
	/** With a connection it is there in a moment; nobody has to read about that. */
	let slow = $state(false);
	$effect(() => {
		slow = false;
		if (!pressed) return;
		const timer = setTimeout(() => (slow = true), 2500);
		return () => clearTimeout(timer);
	});
	const waits = $derived(!!pressed && (slow || !$connected));
	/** Nobody may lose it by surprise: it says so from the first day on, and louder on the last. */
	const gone = $derived(cancelled ? '' : goneWords(goneAt(meeting), $now, $currentLocale ?? undefined, $_));
	const goneSoon = $derived(goneAt(meeting) - $now < DAY);
	const items = $derived(menuOf(meeting, $now, onchange));
	let menuAt = $state<{ x: number; y: number } | null>(null);

	const groups = $derived.by(() => {
		const name = $nameOfPerson;
		const list = (people: string[]) => new Intl.ListFormat($currentLocale ?? undefined, { type: 'conjunction' })
			.format(people.length > NAMES && !everyName ? [...people.slice(0, NAMES), $_('meet.more_people', { values: { n: people.length - NAMES } })] : people);
		const said = (coming: Coming) => meeting.answers.filter((answer) => answer.coming === coming)
			.map((answer) => (answer.lateMinutes && !over ? $_('meet.name_late', { values: { name: name(answer.userId), n: answer.lateMinutes } }) : name(answer.userId)));
		const silent = (ids: number[]) => (over || cancelled ? [] : ids.filter((one) => !answerOf(meeting, one)));
		const could = silent(meeting.couldUserIds ?? []);
		const open = silent(meeting.askedUserIds).filter((one) => !could.includes(one));
		return [
			{ label: $_(over ? 'meet.came' : 'meet.they_come'), people: said('yes') },
			{ label: $_('meet.maybe'), people: said('maybe') },
			{ label: $_('meet.said_they_can'), people: could.map((one) => name(one)) },
			{ label: $_('meet.they_cant'), people: said('no') },
			{ label: $_('meet.no_answer_yet'), people: open.map((one) => name(one)) }
		].filter((group) => group.people.length).map((group) => ({ label: group.label, names: list(group.people), cut: group.people.length > NAMES && !everyName }));
	});

	function openMenu(event: MouseEvent): void {
		if (!items.length || (event.target as Element).closest('a, input')) return;
		event.preventDefault();
		event.stopPropagation();
		menuAt = { x: event.clientX, y: event.clientY };
	}
</script>

<article class="meeting" data-planned={meeting.meetingId} class:quiet={over || cancelled} aria-labelledby="{id}-title" oncontextmenu={openMenu}>
	<header>
		<Icon name="calendar" size={16} />
		<h3 id="{id}-title" class:struck={cancelled}>{meeting.title}</h3>
		{#if items.length}<Menu {items} label={$_('meet.menu')} triggerLabel={$_('meet.menu')} class="w-ibtn w-ibtn--sm" align="end" heading={meeting.title}><Icon name="more" size={16} /></Menu>{/if}
	</header>
	<p class="when" class:struck={cancelled}>
		<time datetime={new Date(meeting.startsAtMillis).toISOString()}>{when.day} · {when.time}</time>
		{#if !over && !cancelled}<span>{begins && meeting.startsAtMillis <= $now ? $_('meet.running') : when.away}</span>{/if}
	</p>
	{#if cancelled}<p class="state">{$_('meet.cancelled')}</p>
	{:else if meeting.movedFromMillis && !over}<p class="state">{$_('meet.moved_from', { values: { when: whenOf({ startsAtMillis: meeting.movedFromMillis, lengthMinutes: 0 }, $now, $currentLocale ?? undefined).short } })}</p>{/if}
	{#if voice && !over && !cancelled}<p class="where"><Icon name="voice" size={14} />{voice.name}</p>{/if}
	{#if meeting.note}<p class="note">{meeting.note}</p>{/if}
	{#if !over && !cancelled}
		<div class="answer">
			<div data-answers="asked moved"><Segmented label={$_('meet.are_you_coming')} controlled value={mine?.coming} options={[{ value: 'yes', label: $_('meet.coming') }, { value: 'maybe', label: $_('meet.maybe') }, { value: 'no', label: $_('meet.cant') }]} onchange={(coming) => press(meeting, coming)} /></div>
			{#if mayBeLate}<button type="button" class="w-btn w-btn--sm late" aria-pressed={!!mine?.lateMinutes} onclick={() => press(meeting, 'yes', mine?.lateMinutes ? 0 : 5)}>{$_('meet.im_late')}</button>{/if}
			{#if begins && voice}<button type="button" data-answers="begins" class="w-btn w-btn--primary w-btn--sm" onclick={() => void hopIn(voice.id)}><Icon name="voice" size={14} />{$_('meet.join_in', { values: { room: voice.name } })}</button>{/if}
		</div>
		<p class="waits" role="status">{waits ? $_('meet.waits') : ''}</p>
	{/if}
	{#if over && !cancelled}
		<div class="answer">
			<button type="button" class="w-btn w-btn--sm" onclick={() => void saveAsFile(meeting)}><Icon name="download" size={14} />{$_('meet.save_file')}</button>
			<button type="button" class="w-btn w-btn--sm" onclick={() => void copyAsText(meeting)}><Icon name="copy" size={14} />{$_('meet.copy')}</button>
			{#if meeting.mayChange}
				<Select ariaLabel={$_('meet.keep_for')} heading={$_('meet.keep_for')} controlled options={keepChoices(keepLabelOf(meeting.keepMillis), $_, $now - endOf(meeting))} value={keepLabelOf(meeting.keepMillis)} onchange={(label) => void keepFor(meeting, label)} />
				<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={() => void askAndThrowAway(meeting)}><Icon name="trash" size={14} />{$_('meet.throw_away')}</button>
			{/if}
		</div>
	{/if}
	{#if groups.length}
		<dl>{#each groups as group (group.label)}<div><dt>{group.label}</dt><dd>{#if group.cut}<button type="button" class="names" onclick={() => (everyName = true)}>{group.names}</button>{:else}{group.names}{/if}</dd></div>{/each}</dl>
	{/if}
	{#if gone}<p class="state" class:soon={goneSoon}>{gone}</p>{/if}
</article>
{#if menuAt}<ContextMenu open x={menuAt.x} y={menuAt.y} {items} ariaLabel={$_('meet.menu')} headerLabel={meeting.title} onClose={() => (menuAt = null)} />{/if}

<style>
	.meeting { box-sizing:border-box; display:flex; flex-direction:column; gap:8px; max-width:34rem; padding:12px 14px 14px; border:var(--w-bw) solid var(--w-line-strong); border-radius:var(--radius-md); background:var(--w-bg2); color:var(--w-text); font:var(--w-t-ui); overflow-wrap:anywhere; }
	.quiet { border-color:var(--w-line); background:none; }
	header { display:flex; align-items:center; gap:8px; min-height:28px; color:var(--w-mute); }
	h3 { flex:1; min-width:0; margin:0; color:var(--w-text); font:var(--w-t-heading); }
	.quiet h3 { color:var(--w-mute); }
	p { margin:0; line-height:inherit; }
	.struck { text-decoration:line-through; }
	.when time { font-weight:600; }
	.when { display:flex; flex-wrap:wrap; gap:0 8px; }
	.when span { color:var(--w-mute); }
	.quiet .when time { font-weight:400; color:var(--w-mute); }
	.state, .where, .waits { color:var(--w-mute); font:var(--w-t-small); }
	.soon { color:var(--w-sig); }
	/* Stays in the page while empty, or a screen reader would not hear the words come in. */
	.waits:empty { margin-top:-8px; }
	.names { padding:0; border:0; background:none; color:inherit; font:inherit; text-align:start; text-decoration:underline; text-decoration-color:var(--w-line-strong); text-underline-offset:3px; cursor:pointer; }
	.where { display:flex; align-items:center; gap:6px; }
	.note { color:var(--w-mute); white-space:pre-line; }
	.answer { display:flex; flex-wrap:wrap; align-items:center; gap:8px; }
	.late[aria-pressed='true'] { border-color:var(--w-accent); background:var(--w-accent-soft); }
	dl { display:grid; gap:2px; margin:0; font:var(--w-t-small); }
	dl div { display:flex; gap:8px; }
	dt { flex:none; min-width:6.5em; color:var(--w-mute); }
	dd { min-width:0; margin:0; }
</style>
