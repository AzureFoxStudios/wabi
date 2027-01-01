<!-- A street with eight houses, each in another look. Pressed, the whole page tries that look on. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { initializeTheme } from '$lib/theme/initTheme';
	import { applyTheme } from '$lib/theme/themeManager';
	import { themePreviewAttributes, themePreviewStyle } from '$lib/theme/themePicker';
	import { THEMES, type Theme } from '$lib/theme/themes';
	import { currentTheme } from '$lib/theme/themeStore';
	import { HOUSES } from './Hill.svelte';

	const EIGHT = ['wabi-ink', 'light', 'riso', 'krathong', 'sakura', 'high-contrast', 'forest', 'ember'];
	/** Pieces of the drawing that are all as wide as high parts: the tall house needs more air above it. */
	const VIEWS = ['1264 428 216 144', '1371 328 242 161', '1024 380 216 144'];

	let tried = $state<string | null>(null);
	/** Somebody who came with another look finds it in the first place, so there is a way back to it. */
	const street: Theme[] = $derived(EIGHT.includes($currentTheme.id) ? EIGHT.map((id) => THEMES[id]) : [$currentTheme, ...EIGHT.slice(0, 7).map((id) => THEMES[id])]);

	/** Only on this page, until it is loaded again: nothing is stored, so every place keeps the look it has. */
	function tryOn(theme: Theme) {
		tried = theme.id;
		if (theme.id === $currentTheme.id) void initializeTheme(false);
		else applyTheme(theme);
	}
</script>

<section class="street wrap">
	<h2 id="street">{$_('opening_story.paint_title')}</h2>
	<div class="read">
		<p>{$_('opening_story.paint_1', { values: { count: Object.keys(THEMES).length } })}</p>
		<p>{$_('opening_story.paint_2')}</p>
	</div>
	<div class="tiles" role="group" aria-labelledby="street">
		{#each street as theme, at (theme.id)}
			<button type="button" class="tile op-tile" style={themePreviewStyle(theme)} {...themePreviewAttributes(theme)} aria-pressed={(tried ?? $currentTheme.id) === theme.id} onclick={() => tryOn(theme)}>
				<svg viewBox={VIEWS[at % 3]} aria-hidden="true"><use href={HOUSES[at % 3].id} /></svg>
				<span>{EIGHT.includes(theme.id) ? theme.name.split(' · ')[0] : $_('opening_story.yours')}</span>
			</button>
		{/each}
	</div>
</section>

<style>
	.street {
		padding-block: 72px;
	}
	.read {
		max-width: 38em;
		margin-top: 12px;
	}
	.read p + p {
		margin-top: 8px;
	}
	.tiles {
		display: grid;
		grid-template-columns: repeat(4, minmax(0, 1fr));
		margin-top: 26px;
		outline: 1px solid var(--w-line-strong);
		outline-offset: -1px;
	}
	.tile {
		display: flex;
		flex-direction: column;
		min-width: 0;
		padding: 0;
		border: 0;
		border-radius: 0;
		background: var(--w-bg);
		color: var(--w-text);
		font: 500 calc(13px * var(--w-fs)) / 1.3 var(--w-sans);
		text-align: start;
		cursor: pointer;
	}
	svg {
		display: block;
		width: 100%;
		height: auto;
		background: linear-gradient(to top, var(--hill-b) 22%, var(--sky) 0);
	}
	.tile span {
		flex: 1;
		display: flex;
		align-items: center;
		width: 100%;
		min-height: 48px;
		padding: 5px 8px;
		border-top: 4px solid transparent;
		overflow-wrap: anywhere;
	}
	/* The light is on in the house one lives in. */
	.tile[aria-pressed='true'] span {
		border-color: var(--w-warn);
	}
	/* Inside, in the colours of this house: outside it would lie on the neighbours. */
	.tile:focus-visible {
		outline: 3px solid var(--w-text);
		outline-offset: -3px;
	}
	@media (forced-colors: active) {
		.tile span {
			border-color: ButtonFace;
		}
		.tile[aria-pressed='true'] span {
			border-color: Highlight;
		}
	}
	@media (max-width: 400px) {
		.tiles {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
		.tile {
			font-size: calc(15px * var(--w-fs));
		}
	}
	@media (min-width: 760px) {
		.street {
			padding-block: 96px;
		}
		.tiles {
			margin-top: 32px;
		}
		.tile {
			font-size: calc(15px * var(--w-fs));
		}
		.tile span {
			padding-inline: 14px;
		}
	}
	@media (min-width: 901px) {
		.tiles {
			grid-template-columns: repeat(8, minmax(0, 1fr));
		}
	}
	@media (min-width: 1180px) {
		.street {
			padding-block: 112px;
		}
	}
</style>
