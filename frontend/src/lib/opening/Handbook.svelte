<!-- The wiki "handbook", open at the page that answers Leo. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { CREW } from './crew';
	import Face from './Face.svelte';

	let { at }: { at: (hour: number, minute: number) => string } = $props();
</script>

<div class="window">
	<div class="tree" aria-hidden="true">
		<p class="cap">{$_('opening_story.pages')}</p>
		<p><Icon name="chevDown" size={14} />{$_('opening_story.page_start')}</p>
		<p class="under open">{$_('opening_story.page_game')}</p>
		<p class="under">{$_('opening_story.page_rules')}</p>
		<p class="under">{$_('opening_story.page_build')}</p>
		<p>{$_('opening_story.page_who')}</p>
	</div>
	<div class="page">
		<p class="path" aria-hidden="true">{$_('opening_story.page_start')}<Icon name="chevRight" size={14} /><b>{$_('opening_story.page_game')}</b><span><Icon name="pencil" size={15} />{$_('opening_story.edit')}</span></p>
		<p class="title">{$_('opening_story.page_game')}</p>
		<p class="by"><Face who="nora" size={20} />{$_('opening_story.made_by', { values: { name: CREW.nora.name } })}</p>
		<p>{$_('opening_story.page_when', { values: { time: at(21, 0) } })}</p>
		<p class="title part">{$_('opening_story.page_late')}</p>
		<p>{$_('opening_story.page_late_1', { values: { time: at(21, 10) } })}</p>
	</div>
</div>

<style>
	.window {
		display: grid;
	}
	.tree {
		display: none;
		padding: 12px 0;
		border-right: 1px solid var(--w-line);
		background: var(--w-bg2);
	}
	.tree p {
		display: flex;
		align-items: center;
		gap: 8px;
		min-height: 34px;
		padding: 0 16px;
		color: var(--w-mute);
		font: var(--w-t-ui);
	}
	.tree .cap {
		font: 500 11px / 16px var(--w-mono);
		letter-spacing: 0.1em;
		text-transform: uppercase;
	}
	.tree .under {
		padding-left: 38px;
	}
	.tree .open {
		margin: 0 8px;
		padding-left: 30px;
		border-radius: 6px;
		background: var(--w-raise);
		color: var(--w-text);
	}
	.page {
		min-width: 0;
		padding: 0 20px 28px;
		font: 400 calc(17px * var(--w-fs)) / var(--open) var(--w-sans);
	}
	.path {
		display: flex;
		align-items: center;
		gap: 8px;
		height: 46px;
		margin: 0 -20px;
		padding: 0 20px;
		border-bottom: 1px solid var(--w-line);
		color: var(--w-mute);
		font: var(--w-t-small);
		white-space: nowrap;
	}
	.path b {
		overflow: hidden;
		color: var(--w-text);
		font-weight: 400;
		text-overflow: ellipsis;
	}
	.path span {
		display: flex;
		align-items: center;
		gap: 7px;
		margin-left: auto;
		color: var(--w-text);
	}
	.title {
		margin-top: 24px;
		font: 600 calc(30px * var(--w-fs)) / var(--snug) var(--w-serif);
	}
	.part {
		margin-top: 20px;
		font-size: calc(21px * var(--w-fs));
	}
	.by {
		display: flex;
		align-items: center;
		gap: 9px;
		margin: 10px 0 14px;
		padding-bottom: 14px;
		border-bottom: 1px solid var(--w-line);
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	@media (min-width: 620px) {
		.window {
			grid-template-columns: 204px minmax(0, 1fr);
		}
		.tree {
			display: block;
		}
		.page {
			padding: 0 32px 36px;
		}
		.path {
			margin: 0 -32px;
			padding: 0 32px;
		}
		.title:not(.part) {
			margin-top: 30px;
			font-size: calc(36px * var(--w-fs));
		}
	}
</style>
