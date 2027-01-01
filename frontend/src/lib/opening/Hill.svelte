<!--
	The hill at night, in the colours of the look (styles/opening.css). For somebody who comes back, up to
	three of their places have a sign on a house. The list beside it says the same in words, so the signs
	are only there for the eye and the finger.
-->
<script module lang="ts">
	/** Cuts a house out of the drawing: its id, and the piece of the drawing it stands in. */
	export const HOUSES = [
		{ id: '#op-house-1', view: '1258 420 220 156' },
		{ id: '#op-house-2', view: '1396 336 170 154' },
		{ id: '#op-house-3', view: '1040 404 186 118' }
	] as const;
</script>

<script lang="ts">
	import { rests } from './motion.svelte';

	interface Sign {
		name: string;
		href: string;
		open: (event: MouseEvent) => void;
	}
	interface Props {
		/** Somebody who comes back. */
		known?: boolean;
		/** More places than houses: the hill makes room for the list. */
		small?: boolean;
		signs?: Sign[];
	}
	let { known = false, small = false, signs = [] }: Props = $props();
</script>

<div class="hill" class:known class:small {@attach rests}>
	<svg class="moon" viewBox="0 0 144 144" aria-hidden="true"><g id="op-ring"><path class="op-moon" d="M34 138c1-2 5-5 3-10-2-5-12-11-17-18-5-6-11-13-13-21-3-8-4-17-3-26 1-8 4-17 8-24 4-7 11-14 17-19 7-5 15-9 23-10 8-2 17-3 25-2 7 2 15 4 22 8 7 4 14 8 19 14 5 6 10 13 13 20 3 7 5 15 5 23 0 8-2 17-5 24-3 7-8 14-14 19-6 5-13 9-20 12-8 2-19 2-23 2-4 0-3-1 0-2 3-2 14-4 20-7 5-3 11-8 15-13 4-5 7-10 10-16 2-6 4-13 5-19 0-6 0-13-2-20-2-6-6-12-10-17-4-6-10-10-16-13-6-3-14-4-20-4-7 0-14 1-20 3-6 3-11 7-16 11-5 4-9 9-12 15-3 5-4 12-6 18-1 6-1 12 0 19 1 6 3 13 6 19 2 7 9 17 10 22 1 6-3 10-4 12z"/><path class="op-sky op-stroke" d="M13 55c4-5 11-22 20-29 8-7 21-13 32-14 11-1 24 1 34 6 10 5 20 20 25 24M37 30c2-2 9-6 14-8 5-2 11-4 16-4 6 0 11 0 17 1 5 2 12 6 15 7M55 10c5 0 19-2 27-1 9 2 18 5 25 10 7 5 14 12 18 19 5 8 7 21 9 25M126 91c-2 3-5 10-8 14-3 4-7 8-11 11-5 3-9 6-14 8-5 2-13 3-15 3M119 112c-1 1-6 6-9 8-4 3-8 5-11 7-4 1-8 3-12 4-4 0-11 1-13 1"/><path class="op-moon op-stroke" d="M62 4c3 0 13-1 18 0 6 1 12 2 18 5 5 2 10 5 15 9 4 3 10 10 12 12M96 30c1 2 6 5 8 7 3 3 5 6 7 9 2 3 4 6 5 9 1 4 2 9 2 11"/></g><path class="op-star op-stroke" d="M-26 150h0M60 176h0"/><path class="op-star op-twinkle op-stroke" d="M158 164h0"/></svg>
	<div class="art">
		<svg viewBox="0 0 2400 640" aria-hidden="true"><defs><path id="op-pine" d="M0-100L6-78L3-80L11-54L5-57L13-31L7-34L21-8L2-6L2 4L-2 4L-2-6L-16-6L-7-32L-16-30L-5-56L-11-53L-3-80L-6-76z"/><path id="op-fir" d="M0-100L5-83L2-85L9-64L4-66L13-45L6-48L16-26L7-29L21-8L2-6L2 4L-2 4L-2-6L-20-6L-7-28L-15-25L-6-47L-13-44L-4-65L-10-62L-2-84L-5-81z"/></defs><path class="op-star op-twinkle op-stroke" d="M1240 75h0"/><path class="op-star op-stroke" d="M1390 40h0M1460 120h0M1555 60h0M1800 60h0M1960 40h0M2120 80h0"/>
			<path class="op-a" d="M0 470c42-5 167-29 250-30 83-1 165 25 250 22 85-3 180-20 260-42 80-22 150-62 220-90 70-28 142-60 200-80 58-20 100-38 150-38 50 0 97 22 150 38 53 16 108 52 170 55 62 3 133-44 200-40 67 4 108 46 200 65 92 19 292 42 350 50V660H0z"/><path class="op-edge op-stroke" d="M1010 345c18-7 77-32 110-45 33-13 75-27 90-32M1385 236c16 6 66 28 95 39 29 11 67 24 80 29M1800 300c12-2 45-13 70-10 25 3 67 22 80 26M300 462c20 2 83 8 120 10 37 2 83 3 100 4"/>
			<g><path class="op-side" d="M1966 308h16v12l-16 10z"/><path class="op-wall" d="M1948 330v-22l9-11l9 11v22z"/><path class="op-roof" d="M1956 292h19l11 19l-17 2z"/><path class="op-line op-stroke" d="M1964 302c2 0 10-1 12-1"/><path class="op-shade" d="M1945 313l11-21l1 8l-8 16z"/><path class="op-lit" d="M1954 312h6v6h-6z"/></g>
			<g><path class="op-side" d="M1690 298h18v12l-18 10z"/><path class="op-wall" d="M1672 320v-22l9-11l9 11v22z"/><path class="op-roof" d="M1680 282h21l11 19l-19 2z"/><path class="op-line op-stroke" d="M1688 292c2 0 11-1 13-1"/><path class="op-shade" d="M1669 303l11-21l1 8l-8 16z"/><path class="op-lit" d="M1678 302h6v6h-6z"/></g><path class="op-cut" d="M560 452c33-2 127-5 200-12 73-7 162-23 240-30 78-7 223-13 230-12 7 1-118 11-190 20-72 9-160 28-240 34-80 6-200 0-240 0z"/>
			<path class="op-b" d="M0 520c67-3 283-18 400-20 117-2 217 12 300 8 83-4 133-15 200-34 67-19 133-55 200-78 67-23 142-47 200-58 58-11 92-17 150-10 58 7 125 39 200 50 75 11 167 17 250 14 83-3 167-37 250-32 83 5 208 50 250 60V660H0z"/><path class="op-cut op-stroke" d="M960 470c17-6 67-26 100-38 33-12 83-28 100-34M1540 366c13 4 57 19 80 26 23 7 50 13 60 16M420 520c23 1 100 3 140 4 40 1 83 2 100 2"/>
			<g class="op-far"><use href="#op-pine" transform="translate(1190 372)scale(.34)"/><use href="#op-pine" transform="translate(1207 366)scale(.46)"/><use href="#op-pine" transform="translate(1226 364)scale(.28)"/><use href="#op-pine" transform="translate(1540 350)scale(.40)"/><use href="#op-pine" transform="translate(1556 354)scale(.56)"/><use href="#op-pine" transform="translate(1575 358)scale(.36)"/></g>
			<g><path class="op-wall" d="M1370 309v-15h7v20z"/><path class="op-roof" d="M1368 294v-4h11v4z"/><path class="op-side" d="M1364 320h38v24l-38 10z"/><path class="op-wall" d="M1330 354v-34l17-20l17 20v34z"/><path class="op-roof" d="M1346 295h42l22 30l-41 2z"/><path class="op-line op-stroke" d="M1360 310c5 0 23 0 27-1"/><path class="op-shade" d="M1325 327l21-32l1 8l-18 27z"/><path class="op-lit" d="M1342 328h10v11h-10zM1376 329h12v9h-12z"/><path class="op-side" d="M1381 329h2v9h-2z"/></g>
			<g><path class="op-side" d="M1688 374h-30v22l30 10z"/><path class="op-wall" d="M1720 406v-32l-16-19l-16 19v32z"/><path class="op-shade" d="M1705 350h-34l-21 29l33 2z"/><path class="op-line op-stroke" d="M1692 365c-4 0-19-1-22-1"/><path class="op-roof" d="M1725 381l-20-31l-1 8l17 26z"/><path class="op-lamp" d="M1709 380h-10v10h10z"/></g>
			<g class="op-left"><path class="op-side" d="M726 494h28v18l-28 10z"/><path class="op-wall" d="M700 522v-28l13-16l13 16v28z"/><path class="op-roof" d="M712 473h31l17 25l-30 2z"/><path class="op-line op-stroke" d="M723 486c4 0 17-1 20-1"/><path class="op-shade" d="M696 500l16-27l1 8l-13 22z"/><path class="op-lit" d="M709 500h8v8h-8zM736 502h8v7h-8z"/></g>
			<g class="op-left"><path class="op-side" d="M832 492h-16v12l16 10z"/><path class="op-wall" d="M850 514v-22l-9-11l-9 11v22z"/><path class="op-shade" d="M842 476h-19l-11 19l17 2z"/><path class="op-line op-stroke" d="M834 486c-2 0-10-1-12-1"/><path class="op-roof" d="M853 497l-11-21l-1 8l8 16z"/><path class="op-lit" d="M844 496h-6v6h6z"/></g><path class="op-cut" d="M1480 452c37-3 140-18 220-20 80-2 177 10 260 8 83-2 237-22 240-20 3 2-140 27-220 32-80 5-177-2-260-2-83 0-200 2-240 2z"/>
			<path class="op-c" d="M0 560c83-1 367-1 500-4 133-3 217-6 300-14 83-8 133-24 200-36 67-12 133-27 200-36 67-9 133-19 200-18 67 1 117 26 200 24 83-2 208-32 300-36 92-4 167 7 250 12 83 5 208 15 250 18V660H0z"/><path class="op-way" d="M1345 371l-4 4l-7 5l-7 6l-10 5l-12 4l-16 4l-15 4l-13 6l-9 7l-4 8l-5 7l-5 8l-8 7l-10 8l-11 7l-11 7l-13 9l-14 8l-14 8l-9 5l4 4l9-6l13-7l15-9l13-8l11-8l11-8l9-7l9-8l6-8l4-8l5-7l6-7l12-5l15-4l16-5l13-4l10-5l8-6l6-6l4-3z"/><path class="op-wall" d="M1422 482v-42l24-12v54z"/><path class="op-shade" d="M1417 442l29-18v6l-27 17z"/>
			<g id="op-house-2"><path class="op-side" d="M1494 382h46v90l-46 10z"/><path class="op-wall" d="M1444 482v-100l25-30l25 30v100z"/><path class="op-roof" d="M1468 347h51l30 41l-49 2z"/><path class="op-line op-stroke" d="M1483 362c5 0 27 0 33-1M1493 377c8-1 36-2 43-2"/><path class="op-shade" d="M1438 390l30-43l1 8l-27 38z"/><path class="op-lit" d="M1462 392h14v16h-14z"/><path class="op-wall" d="M1468 392h2v16h-2zM1462 398h14v2h-14z"/><path class="op-lit" d="M1462 426h14v16h-14z"/><path class="op-wall" d="M1468 426h2v16h-2zM1462 432h14v2h-14z"/><path class="op-lit" d="M1509 402h12v15h-12z"/><path class="op-side" d="M1514 402h2v15h-2zM1509 407h12v2h-12z"/><path class="op-lit" d="M1509 432h12v15h-12z"/><path class="op-side" d="M1514 432h2v15h-2zM1509 437h12v2h-12z"/></g>
			<g id="op-house-3"><path class="op-wall" d="M1150 449v-27h10v37z"/><path class="op-roof" d="M1148 422v-4h14v4z"/><path class="op-side" d="M1116 472h92v34l-92 10z"/><path class="op-wall" d="M1058 516v-44l29-42l29 42v44z"/><path class="op-roof" d="M1086 425h99l38 60l-97 2z"/><path class="op-line op-stroke" d="M1107 447c10 0 53 0 64-1M1120 468c14 0 70-1 84-1"/><path class="op-shade" d="M1048 487l38-62l1 8l-35 57z"/><path class="op-lit" d="M1072 480h30v20h-30z"/><path class="op-wall" d="M1086 480h2v20h-2zM1072 487h30v2h-30z"/><path class="op-lit" d="M1136 484h16v14h-16z"/><path class="op-side" d="M1143 484h2v14h-2z"/><path class="op-lit" d="M1172 484h16v14h-16z"/><path class="op-side" d="M1179 484h2v14h-2z"/></g>
			<g><path class="op-side" d="M1788 416h-56v38l56 10z"/><path class="op-wall" d="M1838 464v-48l-25-30l-25 30v48z"/><path class="op-shade" d="M1814 381h-61l-31 42l59 2z"/><path class="op-line op-stroke" d="M1798 397c-7 0-33-1-40-1M1787 411c-8 0-43-1-52-1"/><path class="op-roof" d="M1845 425l-31-44l-1 8l28 39z"/><path class="op-lit" d="M1821 426h-16v18h16z"/><path class="op-wall" d="M1814 426h-2v18h2zM1821 433h-16v2h16z"/><path class="op-lit" d="M1768 430h-14v15h14z"/><path class="op-side" d="M1762 430h-2v15h2zM1768 435h-14v2h14z"/></g>
			<g class="op-tree"><use href="#op-pine" transform="translate(1000 530)scale(.62)"/><use href="#op-fir" transform="translate(1022 536)scale(.90)"/><use href="#op-pine" transform="translate(1046 534)scale(.48)"/><use href="#op-pine" transform="translate(1580 494)scale(.66)"/><use href="#op-fir" transform="translate(1604 500)scale(1.08)"/><use href="#op-pine" transform="translate(1630 498)scale(.78)"/><use href="#op-pine" transform="translate(1940 470)scale(.80)"/><use href="#op-fir" transform="translate(1966 474)scale(1.12)"/><use href="#op-pine" transform="translate(540 566)scale(.48)"/><use href="#op-pine" transform="translate(562 570)scale(.72)"/></g>
			<path class="op-d" d="M0 604c100-1 450-1 600-4 150-3 220-8 300-14 80-6 113-14 180-20 67-6 147-17 220-18 73-1 143 13 220 12 77-1 160-13 240-20 80-7 133-21 240-20 107 1 333 23 400 28V660H0z"/><path class="op-way" d="M1128 518l4 3l6 5l8 6l13 4l18 2l21 1l22 1l19 3l17 5l17 7l12 7l5 6l-2 2l-5 5l-11 6l-14 5l-16 4l-22 4l-24 4l-22 5l-22 9l-21 10l-17 9l-11 5l34 28l9-9l12-12l14-12l14-10l18-7l21-5l22-5l19-6l14-7l13-8l9-8v-11l-9-8l-15-7l-18-7l-19-5l-20-3h-23l-21-1l-16-1l-11-4l-8-5l-5-5l-5-4zM1468 481l-4 5l-5 6l-7 8l-8 6l-11 5l-12 5l-15 5l-18 6l-22 9l-27 10l-24 10l-17 7l4 6l17-7l25-10l26-10l22-9l17-7l15-5l13-5l11-6l9-7l7-8l5-7l3-5z"/><path class="op-c op-stroke" d="M1010 604c12-1 48-5 70-8 22-3 50-7 60-8M1400 592c12-1 53-7 70-8 17-1 25 2 30 2M1650 580c15-2 62-7 90-10 28-3 67-8 80-10"/>
			<path id="op-smoke" class="op-line" d="M1360 440c0-3-1-11 1-16 2-5 9-9 10-14 1-5 0-10-1-14-1-4-6-7-6-12 0-5 2-11 8-16 6-5 24-17 26-16 2 1-12 14-16 20-4 6-6 9-6 14 0 5 6 9 6 14 0 5-2 11-4 16-2 5-8 8-10 12-2 4 2 10 1 12-1 2-7 0-9 0z"/>
			<g id="op-house-1"><path class="op-wall" d="M1356 479v-33h14v44z"/><path class="op-roof" d="M1354 446v-4h18v4z"/><path class="op-side" d="M1360 504h86v56l-86 10z"/><path class="op-wall" d="M1282 570v-66l39-46l39 46v66z"/><path class="op-roof" d="M1320 453h92l48 61l-91 2z"/><path class="op-line op-stroke" d="M1343 475c10 0 51 0 61-1M1360 496c13 0 65-1 78-1"/><path class="op-shade" d="M1273 516l47-63l1 8l-44 58z"/><path class="op-lit" d="M1294 520h20v22h-20z"/><path class="op-wall" d="M1303 520h2v22h-2zM1294 528h20v2h-20z"/><path class="op-lit" d="M1328 522h20v42h-20z"/><path class="op-wall" d="M1337 522h2v42h-2z"/><path class="op-lit" d="M1314 482h14v15h-14z"/><path class="op-wall" d="M1320 482h2v15h-2zM1314 487h14v2h-14z"/><path class="op-lit" d="M1382 525h20v20h-20z"/><path class="op-side" d="M1391 525h2v20h-2zM1382 532h20v2h-20z"/><path class="op-lit" d="M1416 525h20v20h-20z"/><path class="op-side" d="M1425 525h2v20h-2zM1416 532h20v2h-20z"/></g>
			<g class="op-tree"><use href="#op-fir" transform="translate(1512 592)scale(.92)"/><use href="#op-fir" transform="translate(1544 600)scale(1.46)"/><use href="#op-fir" transform="translate(1580 596)scale(1.04)"/><use href="#op-pine" transform="translate(1150 574)scale(.44)"/></g>
			<path class="op-ground" d="M0 632c83 0 350 0 500-2 150-2 292-7 400-8 108-1 167 7 250 4 83-3 158-16 250-20 92-4 200 2 300-2 100-4 183-19 300-20 117-1 333 13 400 16V660H0z"/>
		</svg>
		<div aria-hidden="true">
			{#each signs as { name, href, open }, at}
				<a class="home p{at + 1}" tabindex="-1" {href} onclick={open}><span>{name}</span></a>
			{/each}
		</div>
	</div>
</div>

<style>
	.hill {
		position: absolute;
		z-index: -1;
		inset: 0;
		overflow: hidden;
	}
	.moon {
		position: absolute;
		top: 66px;
		right: var(--pad);
		width: min(22vw, 88px);
		height: min(22vw, 88px);
		overflow: visible;
	}
	/* One pixel lower than the edge: the drawing mostly ends on a part of one. */
	.art {
		position: absolute;
		bottom: -1px;
		left: 50%;
		width: min(387.1vw, 2160px);
		aspect-ratio: 2400 / 640;
		transform: translateX(-54.1667%);
	}
	.art svg {
		display: block;
		width: 100%;
		height: 100%;
	}
	.art svg :global(.op-star) {
		display: none;
	}
	.known .moon {
		top: 62px;
		width: 72px;
		height: 72px;
	}
	@media (max-width: 759px) {
		.small .art {
			width: 130vw;
		}
		.small .moon {
			display: none;
		}
	}

	.home {
		position: absolute;
		color: var(--w-text);
		text-decoration: none;
	}
	.home span {
		position: absolute;
		bottom: calc(100% + 2px);
		left: 50%;
		overflow: hidden;
		/* On a narrow phone the second one would run out of the window. */
		max-width: min(124px, 39vw - 28px);
		padding: 2px 8px 3px;
		border: 1px solid var(--w-line-strong);
		border-radius: 3px;
		background: var(--w-bg);
		font: 600 13px / 1.35 var(--w-serif);
		text-overflow: ellipsis;
		white-space: nowrap;
		transform: translateX(-50%);
	}
	.p1 { top: 68.8%; left: 52.9%; width: 8.2%; height: 21.5%; }
	.p2 { top: 53%; left: 59.1%; width: 5.7%; height: 18%; }
	.p3 { top: 66.2%; left: 43.5%; width: 7.6%; height: 14%; }
	.p1 span { top: calc(100% + 1px); bottom: auto; }
	/* To the right, over the ridge of the tall house: in the middle it looks like the sign of the small one beside it. */
	.p2 span { transform: translateX(calc(-50% + 14px)); }
	.home:hover span,
	:global(.opening:has(.places li:nth-child(1) a:hover)) .p1 span,
	:global(.opening:has(.places li:nth-child(2) a:hover)) .p2 span,
	:global(.opening:has(.places li:nth-child(3) a:hover)) .p3 span {
		border-color: var(--w-accent);
		background: var(--w-text);
		color: var(--w-bg);
	}

	@media (min-width: 760px) {
		.moon {
			top: 96px;
			right: 7%;
			width: 124px;
			height: 124px;
		}
		.home span {
			max-width: 220px;
			font-size: 14px;
		}
	}
	@media (min-width: 1180px) {
		/* To the right of the words, and no end of the drawing is ever inside the window. */
		.hill {
			--wide: 2400px;
			--mid: min(64%, max(0.54 * var(--wide), 54%));
		}
		.art {
			left: var(--mid);
			width: max(var(--wide), 100% + 20px);
		}
		.art svg :global(.op-star) {
			display: inline;
		}
		.moon {
			top: 86px;
			right: auto;
			left: min(64% + 290px, 100% - 190px);
			width: 144px;
			height: 144px;
		}
		/* Over the dip in the hill, which lies to the right of the houses. */
		.known .moon {
			top: 84px;
			left: min(var(--mid) + 308px, 100% - 170px);
			width: 84px;
			height: 84px;
		}
	}
	/* A laptop with little height. */
	@media (min-width: 1180px) and (max-height: 800px) {
		.hill {
			--wide: 1700px;
		}
		.art svg :global(.op-star) {
			display: none;
		}
		.moon {
			top: 104px;
			right: var(--pad);
			left: auto;
			width: 100px;
			height: 100px;
		}
		.known .moon {
			top: 60px;
			right: auto;
			left: calc(var(--mid) + 206px);
		}
		.p2 span {
			transform: translateX(calc(-50% + 20px));
		}
	}
	/* A tablet that lies on its side, and half a window. */
	@media (min-width: 760px) and (max-width: 1179px) and (max-height: 800px) {
		.art {
			left: 64%;
			width: 1600px;
		}
		.moon {
			top: 74px;
			right: var(--pad);
			width: 78px;
			height: 78px;
		}
		.p2 span {
			transform: translateX(calc(-50% + 20px));
		}
	}
	@media (min-width: 1900px) and (min-height: 801px) {
		.hill:not(.known) {
			--wide: 3000px;
		}
		.moon {
			left: calc(var(--mid) + 362px);
			width: 170px;
			height: 170px;
		}
	}
	/* On a small phone the words reach further down: the upper house stays below them. */
	@media (max-width: 759px) and (max-height: 700px) {
		.hill:not(.known) .art {
			width: 312vw;
		}
	}
	/* A phone on its side, or a page that somebody has enlarged. The words stand where two of the houses are. */
	@media (max-height: 520px) and (max-width: 1179px) {
		.hill:not(.known) .art {
			left: 68%;
			width: max(900px, 128vw);
		}
		.known .art {
			left: 54%;
			width: calc(100% + 20px);
		}
		.moon,
		.home,
		.art svg :global(.op-left) {
			display: none;
		}
	}

	@media (prefers-reduced-motion: no-preference) {
		.art :global(.op-lamp) {
			animation: lamp 23s steps(1) infinite;
			animation-play-state: var(--run, running);
		}
		.art :global(#op-smoke) {
			transform-box: fill-box;
			transform-origin: 20% 100%;
			animation: smoke 9s ease-in-out infinite alternate;
			animation-play-state: var(--run, running);
		}
		.hill :global(.op-twinkle) {
			animation: star 5s ease-in-out infinite alternate;
			animation-play-state: var(--run, running);
		}
	}
	@keyframes lamp {
		0%, 14% { opacity: 0; }
		14.1%, 84% { opacity: 1; }
		84.1%, 100% { opacity: 0; }
	}
	@keyframes smoke {
		from { transform: skewX(4deg) scaleY(0.94); }
		to { transform: skewX(-9deg) scaleY(1.05); }
	}
	@keyframes star {
		to { opacity: 0.25; }
	}
</style>
