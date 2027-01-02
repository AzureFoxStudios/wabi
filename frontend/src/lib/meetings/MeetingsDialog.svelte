<!-- What lies ahead in one room, and what was. In a room that forgets its messages this is where a meeting is found again. -->
<script lang="ts">
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import { lookBack } from './book';
	import MeetingCard from './MeetingCard.svelte';
	import QuestionCard from './QuestionCard.svelte';
	import type { Question } from './question';
	import { goneAt, isOver, type Meeting } from './meeting';
	import { now } from './now';

	/** `back`: opened to look at earlier ones. */
	let { channelId, meetings, questions, me, back = false, onclose, onchange, onmark }: { channelId: string; meetings: Meeting[]; questions: Question[]; me: number | null; back?: boolean; onclose: () => void; onchange: (meeting: Meeting) => void; onmark: (question: Question) => void } = $props();
	let read = $state<'no' | 'reading' | 'yes' | 'failed'>('no');
	async function look(): Promise<void> {
		read = 'reading';
		try { await lookBack(channelId, true); read = 'yes'; } catch { read = 'failed'; }
	}
	onMount(() => { if (back) void look(); });
	const before = $derived(meetings.filter((meeting) => isOver(meeting, $now) && goneAt(meeting) > $now).sort((a, b) => b.startsAtMillis - a.startsAtMillis));
	const ahead = $derived(meetings.filter((meeting) => !isOver(meeting, $now)).sort((a, b) => a.startsAtMillis - b.startsAtMillis));
</script>

<BaseModal isOpen onClose={onclose} size="md" padded title={$_(back ? 'meet.earlier' : ahead.length === 1 && !questions.length ? 'meet.one' : 'meet.ahead')} closeLabel={$_('common.close')}>
	<div class="list">
		{#if !back}{#each questions as question (question.meetingId)}<QuestionCard {question} {me} onmark={() => onmark(question)} />{/each}{#each ahead as meeting (meeting.meetingId)}<MeetingCard {meeting} {me} onchange={() => onchange(meeting)} />{:else}{#if !questions.length}<p>{$_('meet.none_ahead')}</p>{/if}{/each}{/if}
		{#if read === 'no' && !back}<button type="button" class="w-btn w-btn--quiet" onclick={() => void look()}>{$_('meet.earlier')}</button>
		{:else}
			{#if !back}<h3>{$_('meet.earlier')}</h3>{/if}
			{#each before as meeting (meeting.meetingId)}<MeetingCard {meeting} {me} onchange={() => onchange(meeting)} />{/each}
			{#if read === 'failed'}<Notice tone="warn" title={$_('meet.no_answer')} onretry={() => void look()} />
			{:else if read === 'reading'}<p role="status">{$_('common.loading')}</p>
			{:else if read === 'yes' && !before.length}<p>{$_('meet.none_earlier')}</p>{/if}
		{/if}
	</div>
</BaseModal>

<style>
	.list { display:grid; gap:12px; }
	.list > button { justify-self:start; }
	h3 { margin:8px 0 0; font:var(--w-t-heading); }
	.list :global(.meeting) { max-width:none; }
</style>
