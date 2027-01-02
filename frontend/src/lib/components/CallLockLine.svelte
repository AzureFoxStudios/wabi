<!-- Whether a call or a voice room is locked from device to device (callLocks.ts), in the words of the chats, and the question where the
     lock needs an answer. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { callLockWords } from '$lib/callLockWords';
	import { peopleInCall } from '$lib/callPeople';
	import { callSessions } from '$lib/callSessionManager';
	import { answerLock, callLockViews } from '$lib/calling';
	import Icon from './ui/Icon.svelte';

	/** `callId` as in callSessionManager, `name` of the other one in a call of two. */
	let { callId, name, onleave }: { callId: string; name: string; onleave: () => void } = $props();
	const view = $derived($callLockViews[callId]);
	const call = $derived($callSessions.get(callId));
	const group = $derived(call !== undefined && call.kind !== 'direct');
	const words = $derived(callLockWords(view, call?.kind));
	/** In a group or a voice room it is about one of them, and never about somebody else. */
	const whose = $derived(call && group ? $peopleInCall(call).find(({ userId }) => userId === (view?.who ?? view?.twice))?.username || $_('calls.lock_somebody') : name);
	const say = (...keys: (string | undefined)[]) => keys.flatMap((key) => (key ? $_(key, { values: { name: whose } }) : [])).join(' ');
	const said = $derived([say(words?.state), say(words?.sentence, words?.more)]);
</script>

{#if words}
	{@const { answer } = words}
	<div class="call-lock" class:call-lock--asks={answer || words.icon === 'warn'} class:call-lock--soon={words.soonOver}>
		<p aria-hidden="true"><Icon name={words.icon} size={14} /><span><span class="call-lock__state">{said[0]}</span>{' '}<span class="call-lock__why">{said[1]}</span></span></p>
		{#if answer}
			<button type="button" class="w-btn w-btn--sm" onclick={() => answerLock(callId, answer.what)}>{$_(answer.label)}</button>
			{#if !group || answer.what === 'talkAnyway'}<button type="button" class="w-btn w-btn--sm w-btn--danger" onclick={onleave}>{$_('calls.leave')}</button>{/if}
		{/if}
	</div>
{/if}
<!-- It is always there, and its words change: only so do most screen readers read them out. -->
<span class="sr-only" role="status">{words && !words.soonOver ? said.join(' ').trim() : ''}</span>

<style>
	.call-lock {
		display: flex;
		flex: none;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px 12px;
		min-height: calc(24px * var(--w-fs));
		padding-bottom: 8px;
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
	.call-lock p {
		display: flex;
		flex: 0 1 auto;
		align-items: flex-start;
		gap: 7px;
		min-width: 0;
		margin: 0;
	}
	.call-lock p :global(svg) {
		flex: none;
		margin-top: 1px;
		color: var(--w-seal);
	}
	.call-lock__state {
		margin-right: 4px;
	}
	.call-lock__why {
		color: var(--w-faint);
		font-weight: 400;
	}
	.call-lock--asks {
		color: var(--w-text);
		font: var(--w-t-small);
	}
	.call-lock--asks .call-lock__why {
		color: var(--w-mute);
	}
	/* The place is taken from the start, so nothing moves when the words come. */
	.call-lock--soon p {
		animation: call-lock-late 1ms 1s both;
	}
	@keyframes call-lock-late {
		from { visibility: hidden; }
		to { visibility: visible; }
	}
	@media (max-width: 768px), (pointer: coarse) {
		.call-lock .w-btn {
			height: 44px;
		}
	}
</style>
