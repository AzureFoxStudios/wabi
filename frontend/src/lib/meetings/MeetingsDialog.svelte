<!-- What lies ahead in one room. In a room that forgets its messages this is where a meeting is found again. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import MeetingCard from './MeetingCard.svelte';
	import { isOver, type Meeting } from './meeting';
	import { now } from './now';

	let { meetings, me, onclose, onchange }: { meetings: Meeting[]; me: number | null; onclose: () => void; onchange: (meeting: Meeting) => void } = $props();
	const ahead = $derived(meetings.filter((meeting) => !isOver(meeting, $now)).sort((a, b) => a.startsAtMillis - b.startsAtMillis));
</script>

<BaseModal isOpen onClose={onclose} size="md" padded title={$_(ahead.length === 1 ? 'meet.one' : 'meet.ahead')} closeLabel={$_('common.close')}>
	<div class="list">
		{#each ahead as meeting (meeting.meetingId)}<MeetingCard {meeting} {me} onchange={() => onchange(meeting)} />{:else}<p>{$_('meet.none_ahead')}</p>{/each}
	</div>
</BaseModal>

<style>
	.list { display:grid; gap:12px; }
	.list :global(.meeting) { max-width:none; }
</style>
