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
		<span class="own-case__status {status}">{$_('mod.status_' + status)}</span>
		<strong>{reason}</strong>
	</header>
	<p>{$_('mod.own_case_note')}</p>
</article>

<style>
	.own-case {
		min-width: 0;
		padding: 20px 0;
		border-top: var(--w-bw) solid var(--w-line);
		color: var(--w-text);
	}
	.own-case.closed {
		opacity: 0.75;
	}
	header {
		display: flex;
		flex-wrap: wrap;
		align-items: baseline;
		gap: 4px 12px;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	header strong {
		min-width: 0;
		overflow-wrap: anywhere;
		color: var(--w-text);
		font: var(--w-t-label);
	}
	/* The same mark as on a report that is somebody else's. */
	.own-case__status {
		color: var(--w-text);
		font: var(--w-t-micro);
		letter-spacing: 0.1em;
		text-transform: uppercase;
	}
	.own-case__status.open {
		color: var(--w-warn);
	}
	p {
		max-width: 62ch;
		margin: 6px 0 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
</style>
