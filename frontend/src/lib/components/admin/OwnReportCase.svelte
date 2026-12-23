<script lang="ts">
	/**
	 * A report about the reader's own message, for a server that lists it at all: its reason and
	 * status, and that somebody else handles it. It is given nothing else to draw. The server decides
	 * what it sends and refuses every action; this only keeps the screen from showing blanks.
	 */
	import { _ } from '$lib/i18n';

	let { status, reason }: { status: string; reason: string } = $props();
</script>

<article class="own-case" class:closed={status === 'resolved' || status === 'dismissed'}>
	<header>
		<span class="own-case__status">{$_('mod.status_' + status)}</span>
		<strong>{reason}</strong>
	</header>
	<p>{$_('mod.own_case_note')}</p>
</article>

<style>
	.own-case { min-width: 0; padding: 16px 18px; border: var(--w-bw, 1px) solid var(--w-line); border-radius: calc(14px * var(--w-rs, 1)); background: var(--w-bg2); color: var(--w-text); }
	.own-case.closed { opacity: 0.75; }
	header { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; font: 400 calc(13px * var(--w-fs, 1))/1.4 var(--w-sans); color: var(--w-mute); }
	header strong { min-width: 0; overflow-wrap: anywhere; color: var(--w-text); font-weight: 600; }
	.own-case__status { text-transform: capitalize; color: var(--w-text); }
	p { margin: 8px 0 0; font: 400 calc(13.5px * var(--w-fs, 1))/1.5 var(--w-sans); color: var(--w-mute); max-width: 62ch; }
</style>
