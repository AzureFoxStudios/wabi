<!-- A meeting between the messages, where it was made, or the question when one could be. -->
<script lang="ts">
	import { getContext } from 'svelte';
	import { _ } from '$lib/i18n';
	import StreamRow from '$lib/components/message/StreamRow.svelte';
	import { colorOf } from '$lib/components/message/streamPeople';
	import MeetingCard from './MeetingCard.svelte';
	import QuestionCard from './QuestionCard.svelte';
	import { meetingBook } from './book';
	import { goneAt, type Meeting } from './meeting';
	import { isOpen, isQuestion, type Planned, type Question } from './question';
	import { nameOfPerson } from './names';
	import { now } from './now';

	let { meeting }: { meeting: Planned } = $props();
	const change = getContext<((meeting: Meeting) => void) | undefined>('change-meeting');
	const mark = getContext<((question: Question) => void) | undefined>('mark-hours');
	const nameOf = (id: number) => $nameOfPerson(id, false);
</script>

<!-- Its time can be up while the page is open. -->
{#if isQuestion(meeting)}
{#if isOpen(meeting, $now)}
<StreamRow kind="stream-meeting" at={meeting.createdAtMicros / 1000} who={[meeting.createdByUserId]} does={$_('meet.asks_when')} {nameOf} colorOf={$colorOf}>
	<div class="card"><QuestionCard question={meeting} me={$meetingBook.me} onmark={() => mark?.(meeting)} /></div>
</StreamRow>
{/if}
{:else if goneAt(meeting) > $now}
<StreamRow kind="stream-meeting" at={meeting.createdAtMicros / 1000} who={[meeting.createdByUserId]} does={$_('meet.made')} {nameOf} colorOf={$colorOf}>
	<div class="card"><MeetingCard {meeting} me={$meetingBook.me} onchange={() => change?.(meeting)} /></div>
</StreamRow>
{/if}

<style>
	.card { margin-top:6px; }
</style>
