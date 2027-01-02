<!-- Whether a call is locked from device to device (callLocks.ts), in the words of the chats, and the question where the lock needs an
     answer. Groups and voice rooms have no lock yet: nothing stands there. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { callLockWords } from '$lib/callLockWords';
	import { answerLock, callLockViews } from '$lib/calling';
	import Icon from './ui/Icon.svelte';

	/** `callId` as in callSessionManager, `name` of the other one. */
	let { callId, name, onleave }: { callId: string; name: string; onleave: () => void } = $props();
	const words = $derived(callLockWords($callLockViews[callId]));
	const values = $derived({ values: { name } });
	const said = $derived(words ? [words.state, words.sentence].map((key) => (key ? $_(key, values) : '')) : ['', '']);
</script>

{#if words}
	{@const { answer } = words}
	<div class="call-lock" class:call-lock--asks={answer} class:call-lock--soon={words.soonOver}>
		<p aria-hidden="true"><Icon name={words.icon} size={14} /><span><span class="call-lock__state">{said[0]}</span>{' '}<span class="call-lock__why">{said[1]}</span></span></p>
		{#if answer}
			<button type="button" class="w-btn w-btn--sm" onclick={() => answerLock(callId, answer.what)}>{$_(answer.label)}</button>
			<button type="button" class="w-btn w-btn--sm w-btn--danger" onclick={onleave}>{$_('calls.leave')}</button>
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
