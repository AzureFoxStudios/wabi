<!-- Settings › Appearance › Effects: how posts, pages and pictures come into a Discussion on this device. -->
<script lang="ts">
	import Select from '$lib/components/ui/Select.svelte';
	import Switch from '$lib/components/ui/Switch.svelte';
	import { _ } from '$lib/i18n';
	import { calm, chooseNews, NEWS_STYLES, newsChoice, type NewsStyle } from './choice';
	import { prepareMoves } from './play';

	function choose(value: string): void {
		chooseNews({ style: value as NewsStyle });
		void prepareMoves();
	}
</script>

<div class="w-srows">
	<div class="w-srow">
		<div class="w-srow__text">
			<p class="w-srow__label">{$_('project_news.set_style')}</p>
			<p class="w-srow__hint">{$_($calm ? 'project_news.set_calm' : `project_news.set_${$newsChoice.style}_hint`)}</p>
		</div>
		<div class="w-srow__control">
			<Select id="project-news-style" ariaLabel={$_('project_news.set_style')} align="end" options={NEWS_STYLES.map((style) => ({ value: style, label: $_(`project_news.set_${style}`) }))} value={$newsChoice.style} onchange={choose} />
		</div>
	</div>
	<div class="w-srow">
		<div class="w-srow__text">
			<p class="w-srow__label" id="project-news-sound">{$_('project_news.set_sound')}</p>
			<p class="w-srow__hint">{$_('project_news.set_sound_hint')}</p>
		</div>
		<div class="w-srow__control">
			<Switch labelledby="project-news-sound" checked={$newsChoice.sound} onchange={(sound) => chooseNews({ sound })} />
		</div>
	</div>
</div>
