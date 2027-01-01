<!--
	Who records the call this person is in, wherever they are in the app: the open call and the Calls
	page say it themselves, and this says it everywhere else, for the whole time.
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { callSessions } from '$lib/callSessionManager';
	import { currentUser } from '$lib/presenceIdentity';
	import {
		directCallRecordingParticipants, groupCallRecordingParticipants, namedRecorders, recordersIn, signIsHere, voiceCallRecordingParticipants
	} from '$lib/callRecordingPresence';

	onMount(signIsHere);

	const unnamed = $derived(
		recordersIn($callSessions.values(), $directCallRecordingParticipants, $groupCallRecordingParticipants, $voiceCallRecordingParticipants)
			.filter((one) => !$namedRecorders.has(one.userId))
	);
	const words = $derived.by(() => {
		const me = $currentUser?.dbUserId ? `user-${$currentUser.dbUserId}` : $currentUser?.id;
		const others = unnamed.filter((one) => one.userId !== me).map((one) => one.username || one.userId);
		if (!others.length) return unnamed.length ? $_('recording.sign_you') : '';
		return $_(others.length === 1 ? 'recording.sign_one' : 'recording.sign_more', { values: { name: others[0], count: others.length - 1 } });
	});
</script>

{#if words}
	<p class="recording-sign" role="status" data-recording-sign><span aria-hidden="true"></span>{words}</p>
{/if}

<style>
	.recording-sign {
		position: fixed;
		/* Under the masthead: its buttons stay visible. */
		top: calc(env(safe-area-inset-top, 0px) + var(--w-mast) + 6px);
		left: 50%;
		z-index: var(--z-call-overlay);
		display: flex;
		align-items: center;
		gap: 6px;
		max-width: calc(100vw - 24px);
		margin: 0;
		padding: 3px 10px;
		overflow: hidden;
		border: 1px solid var(--w-danger);
		border-radius: 999px;
		background: var(--w-bg2);
		color: var(--w-danger);
		font: var(--w-t-caption);
		text-overflow: ellipsis;
		white-space: nowrap;
		pointer-events: none;
		translate: -50% 0;
	}
	span { flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--w-danger); }
</style>
