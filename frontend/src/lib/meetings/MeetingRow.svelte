<!-- A meeting between the messages, where it was made. -->
<script lang="ts">
	import { getContext } from 'svelte';
	import { _ } from '$lib/i18n';
	import StreamRow from '$lib/components/message/StreamRow.svelte';
	import { colorOf } from '$lib/components/message/streamPeople';
	import MeetingCard from './MeetingCard.svelte';
	import { meetingBook } from './book';
	import { goneAt, type Meeting } from './meeting';
	import { nameOfPerson } from './names';
	import { now } from './now';

	let { meeting }: { meeting: Meeting } = $props();
	const change = getContext<((meeting: Meeting) => void) | undefined>('change-meeting');
	const nameOf = (id: number) => $nameOfPerson(id, false);
</script>

<!-- Its time can be up while the page is open. -->
{#if goneAt(meeting) > $now}
<StreamRow kind="stream-meeting" at={meeting.createdAtMicros / 1000} who={[meeting.createdByUserId]} does={$_('meet.made')} {nameOf} colorOf={$colorOf}>
	<div class="card"><MeetingCard {meeting} me={$meetingBook.me} onchange={() => change?.(meeting)} /></div>
</StreamRow>
{/if}

<style>
	.card { margin-top:6px; }
</style>
