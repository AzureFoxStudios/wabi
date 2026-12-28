<script lang="ts">
	/** "codex is reading", "codex read it and has nothing to add": one line, there for a short while. */
	import { _ } from '$lib/i18n';
	import { placeOf, type AiNote } from '$lib/aiSeen';
	import { aiNotes } from '$lib/aiSeenLive';
	import { aiSeenSegments } from './typingRow';

	interface Props {
		channelId: string;
		threadId?: string | null;
		/** Somebody writes: that takes the place of this line. */
		hidden?: boolean;
		/** Whether the AI has written since. A chat knows by itself; a forum looks at its posts. */
		answered?: (note: AiNote) => boolean;
	}
	let { channelId, threadId = null, hidden = false, answered = () => false }: Props = $props();

	const notes = $derived(($aiNotes[placeOf(channelId, threadId)] ?? []).filter((note) => !answered(note)));
	const parts = $derived(aiSeenSegments(notes, (key, options) => $_(key, options)));
	const words = $derived(parts.map((part) => part.text).join(''));
</script>

{#if notes.length > 0 && !hidden}
	<div class="w-typing ai-seen" aria-hidden="true" title={words}>
		<span class="ai-seen__words">{#each parts as part}{#if part.name}<b>{part.text}</b>{:else}{part.text}{/if}{/each}</span>
		{#if notes[0].kind === 'reading'}<span class="w-typing__dots"><i></i><i></i><i></i></span>{/if}
	</div>
{/if}
<!-- Present before it has anything to say, so the first line is announced. -->
<span class="sr-only" role="status">{words}</span>

<style>
	.ai-seen {
		height: auto;
		min-height: calc(16px * var(--w-fs) + 8px);
		margin: 0;
	}
	.ai-seen__words {
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
	}
</style>
