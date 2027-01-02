<!-- The house that grows with the answers of a new server's set-up. It says nothing that the page beside it doesn't say. -->
<script lang="ts">
	import { KEEPS, type Door, type Keep } from './answers';

	let { lit, door, sign, rooms, gate, moon, rules, busy, done }: {
		/** Somebody has a name. */ lit: boolean;
		/** They have a key to it, too. */ door: boolean;
		/** The name on the sign; empty: no sign yet. */ sign: string;
		rooms: number;
		/** `null`: not asked yet. */ gate: Door | null;
		moon: Keep | null;
		rules: number;
		busy: boolean;
		done: boolean;
	} = $props();

	const WINDOWS = Array.from({ length: 8 }, (_, at) => ({ x: 153 + (at % 4) * 27, y: 415 + Math.floor(at / 4) * 27 - (at % 4) * 1.2 }));
	const SHADOW = [-7, -11, -16, -25, -36, -60];
	const LINES = [37, 28, 34, 23, 31];
	const phase = $derived(moon ? KEEPS.indexOf(moon) : 2);
	/** One line, or two of about the same length, as large as the sign allows. */
	const words = $derived.by(() => {
		const all = [...sign.trim()], name = all.length > 34 ? `${all.slice(0, 33).join('')}…` : sign.trim(), parts = name.split(/\s+/);
		let lines = [name];
		if (all.length > 12 && parts.length > 1) for (let at = 1, best = Infinity; at < parts.length; at++) {
			const two = [parts.slice(0, at).join(' '), parts.slice(at).join(' ')], longest = Math.max(...two.map((line) => line.length));
			if (longest < best) { best = longest; lines = two; }
		}
		return { lines, size: Math.min(lines.length > 1 ? 12.5 : 16, Math.floor(1650 / Math.max(1, ...lines.map((line) => line.length))) / 10) };
	});
</script>

<svg class="house" class:busy class:done viewBox="39 0 262 640" preserveAspectRatio="xMidYMax slice" aria-hidden="true">
	<defs>
		<path id="fs-pine" d="M0-100L6-78L3-80L11-54L5-57L13-31L7-34L21-8L2-6L2 4L-2 4L-2-6L-16-6L-7-32L-16-30L-5-56L-11-53L-3-80L-6-76z" />
		<radialGradient id="fs-glow"><stop offset="0" stop-color="var(--lit)" stop-opacity=".55" /><stop offset="1" stop-color="var(--lit)" stop-opacity="0" /></radialGradient>
		<mask id="fs-phase"><rect width="320" height="640" fill="#000" /><circle cx="246" cy="262" r="23" fill="#fff" /><circle class="shadow" cx="246" cy="262" r="24" fill="#000" style:transform="translate({SHADOW[phase]}px, {-phase}px)" /></mask>
	</defs>
	<g fill="var(--star)"><circle cx="40" cy="226" r="1.3" /><circle class="twinkle" cx="96" cy="262" r="1.6" /><circle cx="150" cy="222" r="1.1" /><circle cx="186" cy="286" r="1.2" /><circle cx="26" cy="306" r="1.1" /><circle class="twinkle" cx="296" cy="214" r="1.4" /><circle cx="300" cy="318" r="1.1" /><circle cx="70" cy="330" r="1" /></g>
	<circle cx="246" cy="262" r="23" fill="var(--moon)" opacity=".1" /><circle cx="246" cy="262" r="23" fill="var(--moon)" mask="url(#fs-phase)" />
	<path fill="var(--hill-a)" d="M-460 470c150-30 300 10 460-32 40-14 78-36 124-40 52-4 92 18 138 8 26-6 44-16 58-22 120-44 300 40 460 20V640H-460z" />
	<g fill="var(--hill-c)"><use href="#fs-pine" transform="translate(30 440)scale(.34)" /><use href="#fs-pine" transform="translate(44 436)scale(.44)" /><use href="#fs-pine" transform="translate(292 404)scale(.36)" /><use href="#fs-pine" transform="translate(306 400)scale(.5)" /></g>
	<path fill="var(--hill-b)" d="M-460 520c200 24 330 20 460-14 44-12 92-24 150-26 62-2 120-6 170-14 140-16 300 30 460 24V640H-460z" />
	<path fill="var(--way)" d="M97 482c-4 20 20 38 28 62 9 28-9 62-24 96h108c-2-34-22-66-40-94-16-24-46-40-50-64z" />
	<g>
		<path fill="var(--shade)" d="M196 352v-32h13v34z" /><path fill="var(--roof)" d="M194 320v-5h17v5z" />
		<circle class="smoke" cx="203" cy="308" r="6" /><circle class="smoke late" cx="203" cy="308" r="5" />
		<path fill="var(--side)" d="M138 404h126v66l-126 16z" /><path fill="var(--wall)" d="M77 486v-82l31-46l30 46v82z" />
		<path fill="var(--roof)" d="M107 350h127l42 56l-136 4z" /><path fill="none" stroke="var(--shade)" stroke-width="1.5" stroke-linecap="round" d="M130 366c22 0 84 1 98-1M146 386c30 1 90 0 108-1" />
		<path fill="var(--shade)" d="M66 414l41-64l2 11l-36 57z" />
		<path fill="var(--dark)" d="M97 484v-38a11 11 0 0 1 22 0v38z" /><path class="fades" fill="var(--lit)" opacity={door ? 1 : 0} d="M99 484v-37a9 9 0 0 1 18 0v37z" /><circle cx="114" cy="466" r="1.5" fill="var(--wall)" />
		{#each WINDOWS as at, number (number)}<rect class="window" class:on={number < rooms} x={at.x} y={at.y} width="15" height="16" rx="1.5" />{/each}
	</g>
	<g class="part" class:on={lit}><circle cx="108" cy="394" r="24" fill="url(#fs-glow)" /><circle cx="108" cy="394" r="8" fill="var(--lit)" /><path stroke="var(--wall)" stroke-width="1.6" d="M108 386v16M100 394h16" /></g>
	<path fill="var(--hill-c)" d="M-460 590c200-10 360-4 460-24 34-10 70-14 100-10-4 30-12 60-16 84H-460zM780 560c-200 10-320 0-460-12-40-4-84 0-124 8 14 28 24 54 26 84h558z" />
	<g class="part" class:on={sign.trim() !== ''}>
		<path fill="var(--wall)" d="M229 560v-44h5v44z" /><rect x="183" y="488" width="98" height="36" rx="4" fill="var(--board)" /><rect x="186" y="491" width="92" height="30" rx="2" fill="none" stroke="var(--ink)" stroke-opacity=".4" />
		<text text-anchor="middle" font-weight="600" font-size={words.size} fill="var(--ink)">{#each words.lines as line, at (at)}<tspan x="232" y={words.lines.length > 1 ? 504 + at * 12.5 : 511}>{line}</tspan>{/each}</text>
	</g>
	<g class="part" class:on={rules > 0}>
		<path fill="var(--wall)" d="M62 566v-40h4v40zM98 566v-40h4v40z" /><rect x="56" y="498" width="52" height="42" rx="3" fill="var(--board)" />
		<g stroke="var(--ink)" stroke-opacity=".65" stroke-width="2.4" stroke-linecap="round">{#each LINES.slice(0, rules) as length, at (at)}<path d="M63 {506 + at * 6.6}h{length}" />{/each}</g>
	</g>
	<g class="part" class:on={gate !== null}>
		<path fill="var(--wall)" d="M103 616v-44h7v44zM205 616v-44h7v44z" /><path fill="var(--board)" d="M102 572v-4h9v4zM204 572v-4h9v4z" />
		<g class="bar" class:open={gate === 'open'} fill="var(--board)"><rect x="110" y="580" width="95" height="5" rx="2" /><rect x="110" y="598" width="95" height="5" rx="2" /><path d="M114 576h5v32h-5zM155 576h5v32h-5zM196 576h5v32h-5z" />{#if gate === 'closed'}<path stroke="var(--board)" stroke-width="4" d="M116 604l82-22" />{/if}</g>
	</g>
	<g fill="var(--people)">
		{#each [168, 0, 152] as lamp, at (at)}<g class="walks" style:animation-delay="{at * -1.7}s"><circle cx="160" cy="548" r="4" /><path d="M155 568c0-11 1-15 5-15s5 4 5 15z" />{#if lamp}<circle cx={lamp} cy="562" r="9" fill="url(#fs-glow)" /><circle cx={lamp} cy="562" r="2" fill="var(--lit)" />{/if}</g>{/each}
	</g>
	<g fill="var(--tree)"><use href="#fs-pine" transform="translate(294 560)scale(.62)" /><use href="#fs-pine" transform="translate(12 560)scale(.5)" /></g>
</svg>

<style>
	.house { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; }
	text { font-family: var(--w-serif); }
	.part { opacity: 0; transform: translateY(8px); transition: opacity 0.6s, transform 0.6s; }
	.part.on { opacity: 1; transform: none; }
	.fades { transition: opacity 0.6s; }
	.shadow { transition: transform 0.6s; }
	.window { fill: var(--dark); transition: fill 0.5s; }
	.window.on { fill: var(--lit); }
	.bar { transform-box: fill-box; transform-origin: left center; transition: transform 0.6s; }
	.bar.open { transform: scaleX(0.16) skewY(-24deg); }
	.twinkle { animation: twinkle 4s ease-in-out infinite; }
	.smoke { fill: var(--people); opacity: 0; }
	:is(.busy, .done) .smoke { opacity: 0.4; animation: smoke 4s ease-in infinite; }
	:is(.busy, .done) .smoke.late { animation-delay: -2s; }
	.walks { opacity: 0; }
	.done .walks { opacity: 1; animation: walk 5s linear infinite; }
	@keyframes twinkle { 50% { opacity: 0.25; } }
	@keyframes smoke { 0% { transform: none; opacity: 0; } 25% { opacity: 0.5; } 100% { transform: translate(18px, -46px); opacity: 0; } }
	@keyframes walk { 0% { transform: translate(0, 64px); opacity: 0; } 12%, 88% { opacity: 1; } 100% { transform: translate(-32px, -58px); opacity: 0; } }
</style>
