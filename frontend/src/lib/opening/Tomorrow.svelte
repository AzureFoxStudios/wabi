<!-- The next morning: one house on the hill is still a frame. How somebody gets a place of their own. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { show } from './motion.svelte';

	const REPOSITORY = 'https://github.com/AzureFoxStudios/wabi';
	const FILES = `${REPOSITORY}/releases/download/dev`;
	const GUIDE = `${REPOSITORY}#with-docker-for-a-server-that-stays-on`;
	/** The file for the computer somebody is at comes first. */
	const system = /Android|iPhone|iPad/.test(navigator.userAgent) ? 'phone' : /Windows/.test(navigator.userAgent) ? 'windows' : /Linux/.test(navigator.userAgent) ? 'linux' : 'other';
	const DOWNLOADS = [
		{ name: 'opening_story.get_windows', file: 'Wabi-windows-setup.exe', for: 'windows' },
		{ name: 'opening_story.get_deb', file: 'Wabi-linux.deb', for: 'linux' },
		{ name: 'opening_story.get_rpm', file: 'Wabi-linux.rpm', for: 'linux' }
	].sort((one, other) => Number(other.for === system) - Number(one.for === system));
</script>

<section class="own">
	<div class="dawn">
		<svg class="sun" viewBox="0 0 144 144" aria-hidden="true"><use href="#op-ring" /></svg>
		<svg class="land" viewBox="0 0 2400 520" preserveAspectRatio="xMidYMax slice" aria-hidden="true">
			<path class="op-a" d="M0 300c160-8 380-32 620-74 200-34 360-76 540-78 200-2 360 66 560 98 210 34 470 4 680-30v304H0z"/><path class="op-b" d="M0 372c220-4 460-16 700-46 160-20 280-42 430-44 200-2 350 38 550 48 240 12 520-24 720-38v228H0z"/><g class="op-far"><use href="#op-pine" transform="translate(1016 296)scale(.42)"/><use href="#op-pine" transform="translate(1034 292)scale(.58)"/><use href="#op-pine" transform="translate(1500 300)scale(.5)"/><use href="#op-pine" transform="translate(1520 304)scale(.36)"/><use href="#op-pine" transform="translate(1790 334)scale(.5)"/><use href="#op-pine" transform="translate(1812 334)scale(.7)"/></g><path class="op-c" d="M0 462c200-6 460-14 700-24 120-5 200-8 280-8h500c160 0 320 10 520 2 160-6 300-18 400-22v110H0z"/><path class="op-way" d="M1116 430h38c-2 20-30 30-58 44-38 18-78 27-128 31 44-10 78-21 106-39 24-15 38-22 42-36z"/><g transform="translate(985 177)scale(.8)"><path class="op-lamp op-new" d="M196 206h12l5 26h-22z"/><path class="op-post" d="M76 316l4-12h17l4 12zM226 316l4-12h17l4 12zM306 316l4-12h17l4 12zM386 316l4-12h17l4 12zM466 316l4-12h17l4 12zM322 304v-108h-8v108zM402 304v-108h-8v108zM482 304v-108h-8v108zM234 200h252v-8h-252zM238 258h240v-4h-240zM92 304v-108h-8v108zM242 304v-108h-8v108zM82 200h162v-8h-162zM166 196v-92h-6v92zM89 252l150-54l-2-4l-150 54zM79 209l87-106l-6-6l-87 106zM160 103l87 106l6-6l-87-106zM241 102l87 106l4-4l-87-106zM321 102l87 106l4-4l-87-106zM400 102l87 106l6-4l-87-106zM158 104h252v-8h-252zM194 140h240v-4h-240zM224 176h240v-4h-240z"/><path class="op-shade" d="M508 315l-44-166l-4 2l44 166zM530 315l-44-166l-4 2l44 166zM502 302h22v-4h-22zM496 280h22v-4h-22zM490 258h22v-4h-22zM484 236h22v-4h-22zM478 214h22v-4h-22zM473 192h22v-4h-22zM467 170h22v-4h-22zM8 316l6-10h56l-6 10z"/><path class="op-post" d="M14 306l8-8h44l-6 8z"/></g><g class="op-tree"><use href="#op-pine" transform="translate(716 442)scale(.8)"/><use href="#op-fir" transform="translate(748 442)scale(1.3)"/><use href="#op-pine" transform="translate(786 440)scale(.7)"/><use href="#op-pine" transform="translate(912 434)scale(.6)"/><use href="#op-fir" transform="translate(1590 434)scale(1.4)"/><use href="#op-pine" transform="translate(1630 436)scale(.95)"/><use href="#op-pine" transform="translate(1880 440)scale(.8)"/><use href="#op-fir" transform="translate(1914 440)scale(1.2)"/></g></svg>
		<div class="wrap">
			<p class="when">{$_('opening_story.morning')}</p>
			<h2 id="own" tabindex="-1">{$_('opening_story.own_title')}</h2>
			<p class="read">{$_('opening_story.own_1')}</p>
			<p class="read">{$_('opening_story.alpha')}</p>
		</div>
	</div>
	<div class="ground">
		<div class="wrap ways">
			<div class="read">
				<h3>{$_('opening_story.join_title')}</h3>
				<p>{$_('opening_story.join_1')}</p>
				<div class="buttons"><button type="button" class="w-btn" onclick={() => show('address')}>{$_('opening_story.join_button')}</button></div>
			</div>
			<div class="read">
				<h3>{$_('opening_story.home_title')}</h3>
				<p>{$_('opening_story.home_1')}</p>
				<p>{$_('opening_story.home_2')}</p>
				<p>{$_('opening_story.home_3')}</p>
				<p>{$_('opening_story.home_discord')}</p>
				<div class="buttons">
					{#each DOWNLOADS as { name, file, for: whose } (file)}<a class="w-btn" class:w-btn--primary={whose === system} href="{FILES}/{file}">{$_(name)}</a>{/each}
				</div>
				<p class="small pair"><span>{$_('opening_story.windows_warns')}</span> <a class="word" href="{REPOSITORY}#get-the-app">{$_('opening_story.how_tried')}</a></p>
				<p class="small">{$_('opening_story.mac')}</p>
			</div>
			<div class="read">
				<h3>{$_('opening_story.far_title')}</h3>
				<p>{$_('opening_story.far_1')}</p>
				<p>{$_('opening_story.far_2')}</p>
				<p>{$_('opening_story.far_3')}</p>
				<div class="buttons"><a class="w-btn" href={GUIDE}>{$_('opening_story.far_button')}</a></div>
			</div>
			<div class="read">
				<h3>{$_('opening_story.phone_title')}</h3>
				<p>{$_('opening_story.phone_1')}</p>
				<p>{$_('opening_story.phone_2')}</p>
				<div class="buttons"><a class="w-btn" href="{FILES}/Wabi-android-arm64-debug.apk">{$_('opening_story.get_android')}</a></div>
			</div>
		</div>
		<footer class="wrap">
			<nav aria-label={$_('error_page.project_info')}>
				<a href="/privacy">{$_('error_page.privacy')}</a>
				<a href="/terms">{$_('error_page.terms')}</a>
				<a href={REPOSITORY}>{$_('error_page.source_code')}</a>
			</nav>
		</footer>
	</div>
</section>

<style>
	.dawn {
		--sun: 92px;
		--x: 7%;
		--y: 172px;
		position: relative;
		isolation: isolate;
		overflow: hidden;
		padding: 64px 0 296px;
		background:
			linear-gradient(var(--w-bg), color-mix(in srgb, var(--w-bg) 70%, transparent) 14%, color-mix(in srgb, var(--w-bg) 34%, transparent) 28%, color-mix(in srgb, var(--w-bg) 10%, transparent) 42%, transparent 56%),
			radial-gradient(circle at calc(100% - var(--x) - var(--sun) / 2) calc(100% - var(--y) - var(--sun) / 2), var(--dawn) calc(var(--sun) * 0.62), var(--early) 46%, var(--sky) 92%);
	}
	.when {
		font: 400 calc(20px * var(--w-fs)) / 1.5 var(--w-mono);
	}
	/* The link of the first screen leads here, and the line above belongs to it. */
	h2 {
		margin-top: 6px;
		scroll-margin-top: 64px;
	}
	.dawn .read {
		max-width: 25em;
		margin-top: 10px;
	}
	.land {
		position: absolute;
		z-index: -1;
		bottom: -1px;
		left: 0;
		width: 100%;
		height: 320px;
	}
	.sun {
		--moon: var(--lit);
		--sky: var(--dawn);
		position: absolute;
		z-index: -2;
		right: var(--x);
		bottom: var(--y);
		width: var(--sun);
		height: var(--sun);
		overflow: visible;
	}
	/* The light in the new house goes on for whoever is about to get one. */
	.land :global(.op-new) {
		opacity: 0;
		transition: opacity 0.5s;
	}
	.own:has(.buttons a:is(:hover, :focus-visible, :active)) .land :global(.op-new) {
		opacity: 1;
	}
	.ground {
		background: var(--hill-c);
	}
	.ways {
		display: grid;
		gap: 36px;
		padding-block: 8px 40px;
	}
	h3 {
		font-size: calc(22px * var(--w-fs));
		line-height: var(--snug);
	}
	.ways p {
		max-width: 31em;
		margin-top: 8px;
	}
	.ways .small {
		font-size: calc(15px * var(--w-fs));
	}
	.pair {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		column-gap: 0.5em;
	}
	.buttons {
		display: flex;
		flex-wrap: wrap;
		gap: 10px;
		margin-top: 16px;
	}
	.buttons > * {
		min-height: 48px;
		font-size: calc(16px * var(--w-fs));
	}
	.buttons > :not(.w-btn--primary) {
		border-color: color-mix(in srgb, var(--w-text) 55%, var(--hill-c));
	}
	footer nav {
		display: flex;
		flex-wrap: wrap;
		gap: 0 26px;
		padding-block: 14px 36px;
		border-top: 1px solid color-mix(in srgb, var(--w-text) 20%, var(--hill-c));
	}
	footer a {
		display: inline-flex;
		align-items: center;
		min-height: 44px;
	}

	@media (min-width: 760px) {
		.dawn {
			--sun: 150px;
			--x: 9%;
			--y: clamp(196px, 12.5vw, max(240px, 9.4vw));
			min-height: 560px;
			/* The last line stays above the hill, which is higher on a wider page. */
			padding: 112px 0 max(262px, 16vw);
		}
		/* In a very wide window it grows, so that it never ends inside it. */
		.land {
			width: max(100%, min(125vw, 2400px));
			height: max(400px, 16vw);
		}
		.ways {
			grid-template-columns: repeat(2, minmax(0, 1fr));
			gap: 48px 64px;
			padding-block: 20px 56px;
		}
	}
	@media (min-width: 1180px) {
		h3 {
			font-size: calc(26px * var(--w-fs));
		}
	}
	/* A window with little height: whoever comes here from above sees the first way in at once. */
	@media (min-width: 760px) and (max-height: 800px) {
		.dawn {
			--sun: 110px;
			--y: max(128px, 9.4vw);
			min-height: 340px;
			padding: 48px 0 max(174px, 13.5vw);
		}
		.land {
			width: 100%;
			height: max(290px, 16vw);
		}
	}
	/* There the drawing is wider than the page, and its low side belongs under the words. */
	@media (min-width: 760px) and (max-width: 1179px) and (max-height: 800px) {
		.dawn {
			--y: 19.5vw;
			padding-bottom: max(190px, 19vw);
		}
		.land {
			width: calc(100% + 60vw);
		}
	}
</style>
