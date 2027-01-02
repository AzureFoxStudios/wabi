<!-- Mira's shared screen: Driftwood, the game they build. The colours are the game's own and follow no look.
     The seagull wears three question marks until Theo has named it (the card in Board.svelte). -->
<script lang="ts">
	import { _ } from '$lib/i18n';

	/** One layer of water, wider than the picture by a wave, so that it can run without an end. */
	const water = (y: number, high: number) => `M-160 ${y}q40-${high} 80 0${'t80 0'.repeat(13)}V450H-160z`;
	const ARMS = ['M52 360C96 300 30 262 62 206 78 178 112 190 102 214', 'M496 360C458 292 506 250 470 196 452 170 420 184 432 208', 'M772 360C812 300 748 268 786 212'];
	const FRIENDS = [[166, '#35b8a6'], [216, '#5b86ff'], [366, '#86d4ff'], [410, '#c08cff']] as const;
</script>

<svg viewBox="0 0 800 450" role="img" aria-label={$_('opening_story.alt_screen')}>
	<linearGradient id="op-raft-sky" x2="0" y2="1"><stop stop-color="#111833" /><stop offset=".66" stop-color="#3d5a8a" /></linearGradient>
	<radialGradient id="op-raft-glow"><stop stop-color="#ffcf6b" stop-opacity=".6" /><stop offset="1" stop-color="#ffcf6b" stop-opacity="0" /></radialGradient>
	<path fill="url(#op-raft-sky)" d="M0 0h800v450H0z" />
	<path class="stars" d="M44 150h0M206 52h0M262 132h0M330 40h0M392 176h0M506 92h0M560 34h0M738 110h0M776 176h0M152 190h0" />
	<circle cx="112" cy="88" r="32" fill="#f4e7c3" />
	<path class="water slow" fill="#2c4b78" d={water(296, 12)} />

	<g class="boss">
		<path d="M506 380C506 218 556 138 636 138S766 218 766 380z" />
		{#each ARMS as arm (arm)}<path class="arm" d={arm} /><path class="suckers" d={arm} />{/each}
		<g class="eyes"><ellipse cx="600" cy="232" rx="25" ry="28" /><ellipse cx="676" cy="232" rx="25" ry="28" /><path d="M600 218v28M676 218v28" /></g>
		<path class="brow" d="M570 194l52 18M706 194l-52 18" />
	</g>
	<path class="water" fill="#213d66" d={water(322, 15)} />

	<g class="raft">
		<circle cx="290" cy="146" r="58" fill="url(#op-raft-glow)" />
		<path fill="#7a4f2a" d="M285 146h10v172h-10z" />
		<circle cx="290" cy="146" r="9" fill="#ffcf6b" />
		<path fill="#eadfc4" d="M300 166c62 18 72 78 50 126h-50z" />
		<path fill="none" stroke="#3d5a8a" stroke-width="5" stroke-linecap="round" d="M334 212a14 14 0 1 0 3 12" />
		<path fill="#c8694a" d="M305 262l20-3 3 19-20 3z" />
		<path fill="none" stroke="#c69a62" stroke-width="7" stroke-linecap="round" d="M182 292l-44 76" />
		{#each FRIENDS as [x, colour] (x)}
			<rect {x} y="268" width="30" height="46" rx="15" fill={colour} />
			<path stroke="#111833" stroke-width="5" stroke-linecap="round" d="M{x + 10} 284v3M{x + 20} 284v3" />
		{/each}
		<path fill="none" stroke="#c69a62" stroke-width="5" stroke-linecap="round" d="M430 300q18-50 52-66" />
		<path fill="none" stroke="#fff" stroke-width="1.5" d="M482 234q8 14-2 28" />
		<path fill="#8a5a2f" d="M150 308h302a9 9 0 0 1 0 18H150a9 9 0 0 1 0-18z" />
		<path fill="#a8713d" d="M140 322h322a12 12 0 0 1 0 24H140a12 12 0 0 1 0-24z" />
		<path stroke="#e3cfa4" stroke-width="6" stroke-linecap="round" d="M196 309v36M300 309v36M404 309v36" />
	</g>
	<path class="water" fill="#183052" d={water(352, 17)} />
	<path class="water slow" fill="#10233f" d={water(402, 18)} />

	<g class="gull">
		<path fill="#f5f3ec" d="M354 92c16-16 38-10 48 12 10-22 32-28 48-12-18-2-32 8-41 24-3 6-11 6-14 0-9-16-23-26-41-24z" />
		<path fill="#f0a23c" d="M397 116h10l-5 11z" />
		<path fill="#0b1226" fill-opacity=".72" d="M374 40h56a5 5 0 0 1 5 5v18a5 5 0 0 1-5 5h-56a5 5 0 0 1-5-5V45a5 5 0 0 1 5-5z" />
		<text x="402" y="61">???</text>
	</g>

	<g class="hearts">{#each [34, 66, 98, 130] as x (x)}<path class:lost={x === 130} d="M{x} 36c-9-12-22-2 0 15 22-17 9-27 0-15z" />{/each}</g>
	<path fill="none" stroke="#0b1226" stroke-opacity=".72" stroke-width="16" stroke-linecap="round" d="M540 46h210" />
	<path fill="none" stroke="#ff6b6b" stroke-width="8" stroke-linecap="round" d="M540 46h128" />
</svg>

<style>
	svg {
		display: block;
		width: 100%;
		height: auto;
	}
	.stars {
		stroke: #cfe0ff;
		stroke-width: 4;
		stroke-linecap: round;
	}
	.boss {
		fill: #43346a;
	}
	.arm,
	.suckers,
	.brow,
	.eyes path {
		fill: none;
		stroke: #43346a;
		stroke-width: 28;
		stroke-linecap: round;
	}
	.suckers {
		stroke: #7d68ab;
		stroke-width: 8;
		stroke-dasharray: 0 19;
	}
	.eyes {
		fill: #ffd66b;
		transform-box: fill-box;
		transform-origin: center;
	}
	.eyes path {
		stroke: #1c1430;
		stroke-width: 10;
	}
	.brow {
		stroke: #2c2148;
		stroke-width: 13;
	}
	.raft {
		transform: rotate(-4deg);
		transform-origin: 300px 340px;
	}
	text {
		fill: #fff;
		font: 700 20px var(--w-mono);
		text-anchor: middle;
	}
	.hearts {
		fill: #ff6b6b;
	}
	.lost {
		fill: #0b1226;
		fill-opacity: 0.72;
	}
	@media (prefers-reduced-motion: no-preference) {
		.water {
			animation: waves 7s linear infinite;
			animation-play-state: var(--run, running);
		}
		.slow {
			animation-duration: 12s;
		}
		.raft {
			animation: rock 3.6s ease-in-out infinite alternate;
			animation-play-state: var(--run, running);
		}
		.gull {
			animation: fly 2.7s ease-in-out infinite alternate;
			animation-play-state: var(--run, running);
		}
		.eyes {
			animation: blink 5.3s infinite;
			animation-play-state: var(--run, running);
		}
	}
	@keyframes waves {
		to { transform: translateX(-160px); }
	}
	@keyframes rock {
		to { transform: translateY(7px) rotate(3deg); }
	}
	@keyframes fly {
		to { transform: translate(14px, 12px); }
	}
	@keyframes blink {
		0%, 94%, 100% { transform: none; }
		97% { transform: scaleY(0.08); }
	}
</style>
