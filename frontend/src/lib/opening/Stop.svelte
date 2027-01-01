<!-- One stop of the evening: when and where it is, what happens, and the window in which one sees it. -->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import type { IconName } from '$lib/components/ui/icons';
	import { rests } from './motion.svelte';

	interface Props {
		/** Which arrangement of words and window. */
		kind: 'crew' | 'art' | 'loud' | 'board' | 'book' | 'sketches';
		time: string;
		icon: IconName;
		room: string;
		lead: string;
		text: string[];
		children: Snippet;
	}
	let { kind, time, icon, room, lead, text, children }: Props = $props();
</script>

<section class="stop {kind}" {@attach rests}>
	<p class="clock"><time>{time}</time><span class="tag brushed"><Icon name={icon} size={16} />{room}</span></p>
	<h2 class="lead">{lead}</h2>
	<div class="show">{@render children()}</div>
	<div class="text read">{#each text as line (line)}<p>{line}</p>{/each}</div>
</section>

<style>
	.stop {
		position: relative;
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 16px;
		padding-left: 20px;
	}
	:global(.stop) + .stop {
		margin-top: 68px;
	}
	.show {
		position: relative;
		z-index: 1;
		min-width: 0;
		margin-left: calc(-20px - var(--pad));
		margin-right: calc(-1 * var(--pad));
	}
	.text p {
		max-width: 33em;
	}
	.text p + p {
		margin-top: 12px;
	}

	@media (min-width: 760px) {
		.stop {
			grid-template: 't l' auto 't w' auto 't b' auto / var(--rail) minmax(0, 1fr);
			gap: 0;
			padding: 0;
		}
		:global(.stop) + .stop {
			margin-top: 96px;
		}
		/* The time stays in sight while one reads. Named with its stop: the shared style is as strong as one class. */
		.stop .clock {
			position: sticky;
			top: 28px;
			grid-area: t;
			align-self: start;
		}
		.lead {
			grid-area: l;
		}
		.show {
			grid-area: w;
			margin: 26px 0 0;
		}
		.text {
			grid-area: b;
			margin-top: 24px;
		}
		.art .show {
			max-width: 560px;
		}
		.board .show {
			margin-right: calc(-1 * var(--out));
		}
	}
	@media (min-width: 1180px) {
		:global(.stop) + .stop {
			margin-top: 128px;
		}
		.loud .text,
		.sketches .text {
			display: grid;
			grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
			gap: 48px;
		}
		.loud .text p,
		.sketches .text p {
			margin: 0;
		}
		.art {
			grid-template: 't l . w' auto 't b . w' 1fr / var(--rail) minmax(0, 1fr) 64px 560px;
		}
		.art .show {
			max-width: none;
			margin: 0;
		}
		.art .text {
			position: sticky;
			top: 28px;
			align-self: start;
			max-width: 440px;
		}
		.board {
			grid-template: 't l l l' auto 't b . w' auto / var(--rail) 340px 44px minmax(0, 1fr);
		}
		.board .show {
			margin-top: 30px;
		}
		.book {
			grid-template: 't w . l' auto 't w . b' 1fr / var(--rail) minmax(0, 736px) 56px minmax(280px, 1fr);
		}
		.book .show {
			margin: 0;
		}
	}
</style>
