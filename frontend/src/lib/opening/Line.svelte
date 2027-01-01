<!-- One message in a room of Night Crew. -->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import { CREW, type Who } from './crew';
	import Face from './Face.svelte';

	interface Props {
		who: Who;
		time: string;
		says: string;
		role?: string;
		/** What it answers. */
		to?: { who: Who; says: string };
		marks?: { emoji: string; count: number; mine?: boolean; waits?: boolean }[];
		/** Still to come: its place is kept, so that nothing jumps when it arrives. */
		waits?: boolean;
		/** The three dots, before the words. */
		types?: boolean;
		/** Only for the eye, which sees it go. Nobody is read a message that isn't there any more. */
		quiet?: boolean;
		/** A picture above the words. */
		children?: Snippet;
	}
	let { who, time, says, role, to, marks = [], waits = false, types = false, quiet = false, children }: Props = $props();
</script>

<li class:waits class:types aria-hidden={quiet || undefined} style:--ink="var({CREW[who].ink})">
	<Face {who} size="var(--face)" />
	<p class="by"><b>{CREW[who].name}</b>{#if role}<i>{role}</i>{/if}<time>{time}</time></p>
	{@render children?.()}
	<p class="says">{#if to}<q><b>{CREW[to.who].name}</b> {to.says}</q>{/if}<span>{says}</span></p>
	{#if marks.length}
		<p class="marks">{#each marks as { emoji, count, mine, waits } (emoji)}<span class:mine class:waits>{emoji}<small>{count}</small></span>{/each}</p>
	{/if}
</li>

<style>
	li {
		--face: 32px;
		position: relative;
		padding: 0 0 14px 44px;
		transition: opacity 0.35s, transform 0.35s cubic-bezier(0.3, 1.7, 0.5, 1);
	}
	li > :global(.face) {
		position: absolute;
		top: 2px;
		left: 0;
	}
	.by {
		display: flex;
		align-items: baseline;
		gap: 8px;
		color: color-mix(in srgb, var(--ink) 42%, var(--w-text));
		font: var(--w-t-label);
	}
	.by b {
		font-weight: 500;
	}
	.by i {
		color: var(--w-mute);
		font: 400 11px / 16px var(--w-mono);
		letter-spacing: 0.06em;
	}
	time {
		color: var(--w-mute);
		font: var(--w-t-mono);
		white-space: nowrap;
	}
	.says {
		position: relative;
		color: var(--w-text);
		font: var(--w-t-chat);
		overflow-wrap: anywhere;
	}
	q {
		display: block;
		overflow: hidden;
		margin: 1px 0 2px 8px;
		padding-left: 8px;
		border-left: 2px solid var(--w-accent);
		color: var(--w-mute);
		font: var(--w-t-small);
		text-overflow: ellipsis;
		white-space: nowrap;
		quotes: none;
	}
	.marks {
		display: flex;
		gap: 6px;
		margin-top: 4px;
	}
	.marks span {
		display: inline-flex;
		align-items: center;
		gap: 7px;
		height: 26px;
		padding: 0 9px;
		border: 1px solid var(--w-line);
		border-radius: 13px;
		font-size: 14px;
		line-height: 1;
		transition: opacity 0.35s, transform 0.35s cubic-bezier(0.3, 1.7, 0.5, 1);
	}
	.marks small {
		color: var(--w-mute);
		font: var(--w-t-mono);
	}
	.marks .mine {
		border-color: color-mix(in srgb, var(--w-accent) 60%, transparent);
		background: var(--w-accent-soft);
	}
	.marks .mine small {
		color: var(--w-text);
	}
	.waits {
		opacity: 0;
	}
	.marks .waits {
		transform: scale(0.4);
	}
	.types .says > * {
		visibility: hidden;
	}
	.types .says::before {
		content: '';
		position: absolute;
		top: 9px;
		left: 2px;
		width: 6px;
		height: 6px;
		border-radius: 50%;
		background: var(--w-mute);
		box-shadow: 11px 0 var(--w-mute), 22px 0 var(--w-mute);
		animation: dots 0.7s ease-in-out infinite alternate;
		animation-play-state: var(--run, running);
	}
	@keyframes dots {
		from { opacity: 0.3; }
	}
	@media (min-width: 760px) {
		li {
			--face: 36px;
			padding-left: 48px;
		}
		/* As in Wabi on a computer, the times stand in a column of their own. */
		:global(.times) li time {
			position: absolute;
			top: 3px;
			left: -78px;
			width: 68px;
			text-align: end;
		}
	}
</style>
