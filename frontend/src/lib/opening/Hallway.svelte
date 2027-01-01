<!-- Mira's hallway, where the cable ends: the box that all of it runs on, and what that means. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { rests } from './motion.svelte';

	let { time }: { time: string } = $props();
	const FACTS = [
		{ title: 'opening_story.runs_title', text: ['opening_story.runs_1', 'opening_story.runs_2', 'opening_story.runs_3'] },
		{ title: 'opening_story.reads_title', text: ['opening_story.reads_1', 'opening_story.reads_gone', 'opening_story.reads_2', 'opening_story.reads_3'] },
		{ title: 'opening_story.ai_title', text: ['opening_story.ai_1'] }
	];
</script>

<section class="hall" {@attach rests}>
	<div class="wrap cable">
		<div class="now">
			<p class="clock"><time>{time}</time><span class="tag">{$_('opening_story.hall')}</span></p>
			<h2 class="lead">{$_('opening_story.hall_title')}</h2>
		</div>
		<div class="facts">
			{#each FACTS as { title, text } (title)}
				<div class="read">
					<h3>{$_(title)}</h3>
					<div>{#each text as line (line)}<p class:most={line === 'opening_story.reads_3'}>{$_(line)}</p>{/each}</div>
				</div>
			{/each}
		</div>
		<div class="floor">
			<p class="note">{$_('opening_story.hall_note')}</p>
			<svg viewBox="0 0 460 300" role="img" aria-label={$_('opening_story.alt_hall')}>
				<path class="wire" d="M1 0V255Q1 286 32 286H176" />
				<g class="box" transform="translate(-88 -150) scale(1.5)"><rect x="176" y="214" width="112" height="80" rx="5" /><path d="M190 232h50M190 270h50M190 277h50M190 284h50M186 294v6M278 294v6" /><rect x="192" y="194" width="80" height="20" rx="4" /><path d="M203 194l-8-40M261 194l8-40M206 204h22" /><g class="lights"><circle cx="270" cy="232" r="4" /><circle cx="254" cy="204" r="2.5" /><circle cx="244" cy="204" r="2.5" /></g></g>
				<g class="cat" transform="translate(-50 -75) scale(1.25)"><path class="tail" d="M374 294c22 3 34-10 27-27-4-9-14-7-13 1" /><path d="M322 300c-7-30 2-56 16-66-8-6-11-15-9-25l-1-18 12 9q9-3 18 0l12-9-1 18c2 10-1 19-9 25 16 10 27 36 20 66z" /></g>
			</svg>
		</div>
	</div>
</section>

<style>
	.hall {
		--bw: min(440px, calc(100vw - 2 * var(--pad)));
		/* The lower edge is the floor. */
		border-bottom: 2px solid var(--w-line-strong);
		background: var(--w-sink);
	}
	.wrap {
		--ends: calc(var(--bw) * 300 / 460);
		position: relative;
		padding-top: 64px;
	}
	.now {
		padding-left: 20px;
	}
	.lead {
		margin-top: 16px;
	}
	.facts {
		padding: 8px 0 36px 20px;
	}
	.facts > div {
		margin-top: 24px;
		padding-top: 18px;
		border-top: 1px solid var(--w-line);
	}
	h3 {
		margin-bottom: 8px;
		font-size: calc(19px * var(--w-fs));
		line-height: 1.5;
	}
	.facts p {
		max-width: 34em;
	}
	.facts p + p {
		margin-top: 10px;
	}
	.most {
		font-weight: 600;
	}
	.floor {
		position: relative;
		width: var(--bw);
		margin-top: 56px;
	}
	svg {
		display: block;
		width: 100%;
		height: auto;
		overflow: visible;
		fill: none;
		stroke: var(--w-mute);
		stroke-width: 2;
		stroke-linecap: round;
		stroke-linejoin: round;
	}
	.wire {
		stroke: var(--w-line-strong);
		vector-effect: non-scaling-stroke;
	}
	.box {
		stroke-width: 1.5;
	}
	rect {
		fill: var(--w-raise);
	}
	circle {
		fill: var(--w-online);
		stroke: none;
	}
	.cat path {
		fill: var(--w-text);
		stroke: none;
	}
	.cat .tail {
		fill: none;
		stroke: var(--w-text);
		stroke-width: 7;
	}
	/* It grows upwards, however long it is in another language. */
	.note {
		position: absolute;
		bottom: 81%;
		left: 34%;
		width: 52%;
		padding: 9px 12px;
		border: 1px solid var(--w-line-strong);
		background: var(--w-bg);
		font: 600 calc(15px * var(--w-fs)) / 1.4 var(--w-serif);
		text-wrap: balance;
		transform: rotate(-1.5deg);
	}

	@media (min-width: 760px) {
		.wrap {
			padding-top: 88px;
		}
		.now {
			display: grid;
			grid-template-columns: var(--rail) minmax(0, 1fr);
			padding: 0;
		}
		.lead {
			margin: 0;
		}
		.facts {
			padding: 24px 0 56px var(--rail);
		}
		.facts > div {
			display: grid;
			grid-template-columns: 170px minmax(0, 1fr);
			gap: 24px;
		}
		h3 {
			margin: 0;
		}
	}
	@media (min-width: 1180px) {
		.hall {
			--bw: 480px;
		}
		.wrap {
			display: grid;
			grid-template: 'n f' auto 'b f' 1fr / 480px minmax(0, 1fr);
			column-gap: 88px;
			padding-top: 104px;
		}
		.now {
			display: block;
			grid-area: n;
		}
		.lead {
			margin-top: 22px;
			padding-left: 20px;
		}
		.facts {
			grid-area: f;
			padding: 0 0 88px;
		}
		.facts > div:first-child {
			margin-top: 0;
		}
		.floor {
			grid-area: b;
			align-self: end;
			margin-top: 120px;
		}
	}
	@media (prefers-reduced-motion: no-preference) {
		circle {
			animation: light 2.6s ease-in-out infinite alternate;
			animation-play-state: var(--run, running);
		}
		circle:nth-child(2) {
			animation-duration: 0.9s;
		}
		.tail {
			transform-origin: 374px 294px;
			animation: tail 7s ease-in-out infinite;
			animation-play-state: var(--run, running);
		}
	}
	@keyframes light {
		from { opacity: 0.45; }
	}
	@keyframes tail {
		0%, 78%, 100% { transform: none; }
		84% { transform: rotate(9deg); }
		91% { transform: rotate(-3deg); }
	}
</style>
