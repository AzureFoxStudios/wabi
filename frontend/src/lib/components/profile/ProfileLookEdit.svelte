<!-- What dresses the page: its look, the frame around the portrait, the line under the name, and stickers. -->
<script lang="ts">
	import Icon from '$lib/components/ui/Icon.svelte';
	import { _ } from '$lib/i18n';
	import { FRAMES, isSticker, PAGE_LIMITS as MAX, type ProfilePage } from '$lib/profilePage/model';
	import { frontThemeIds, themePickerGroups, themePreviewAttributes, themePreviewStyle } from '$lib/theme/themePicker';
	import { THEMES } from '$lib/theme/themes';
	import type { Theme } from '$lib/theme/themeTypes';

	let { page = $bindable() }: { page: ProfilePage } = $props();
	const QUICK = ['⭐', '✨', '🔥', '💫', '🌙', '☁️', '🌸', '🍀', '🎧', '🎮', '👾', '🎸', '🎨', '📷', '☕', '🍜', '🐈', '🐸', '🦊', '🪩', '🫧', '🏮', '💌', '⚡'];
	let all = $state(false), picking = $state(false);
	let typed = $state('');
	const full = $derived(page.stickers.length >= MAX.stickers);
	// Six looks, the worn one always among them.
	const front = $derived(frontThemeIds([], page.look || null, false).map((id) => THEMES[id]).filter(Boolean));
	const groups = themePickerGroups(THEMES);

	function stick(sticker: string) {
		if (!full && isSticker(sticker)) page.stickers.push(sticker);
	}
	function type(value: string) {
		const text = value.trim();
		// A pasted row of emoji becomes that many stickers.
		const parts = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].map(({ segment }) => segment).filter(isSticker);
		parts.forEach(stick);
		typed = parts.length ? '' : value;
	}
</script>

{#snippet swatch(theme: Theme)}
	<button type="button" class="pp-swatch theme-art" aria-pressed={page.look === theme.id} style={themePreviewStyle(theme)} {...themePreviewAttributes(theme)} onclick={() => (page.look = theme.id)}>
		<span class="pp-swatch__art" aria-hidden="true"><i></i>Aa<b></b></span>
		<span class="pp-swatch__name">{theme.name}</span>
	</button>
{/snippet}

<section class="pp-card pp-dress" aria-label={$_('ppage.dress')}>
	<div class="pp-pair">
		<label class="pp-field"><span>{$_('ppage.headline')}</span><input class="w-field" type="text" maxlength={MAX.headline} bind:value={page.headline} placeholder={$_('ppage.headline_hint')} /></label>
		<label class="pp-field"><span>{$_('ppage.pronouns')}</span><input class="w-field" type="text" maxlength={MAX.pronouns} bind:value={page.pronouns} placeholder={$_('ppage.pronouns_hint')} /></label>
	</div>

	<fieldset class="pp-field">
		<legend>{$_('ppage.look')}</legend>
		{#if !all}
			<div class="pp-swatches">
				{@render own()}
				{#each front as theme (theme.id)}{@render swatch(theme)}{/each}
			</div>
		{:else}
			<div class="pp-swatches">{@render own()}</div>
			{#each groups as group (group.id)}
				<p class="pp-dress__group">{$_(`settings.appearance.group_${group.id}`)}</p>
				<div class="pp-swatches">{#each group.themes as theme (theme.id)}{@render swatch(theme)}{/each}</div>
			{/each}
		{/if}
		<button type="button" class="pp-link" aria-expanded={all} onclick={() => (all = !all)}><Icon name={all ? 'chevUp' : 'chevDown'} size={14} />{all ? $_('ppage.look_fewer') : $_('ppage.look_all')}</button>
	</fieldset>

	<fieldset class="pp-field">
		<legend>{$_('ppage.frame')}</legend>
		<div class="pp-frames">
			{#each FRAMES as frame (frame)}
				<button type="button" class="pp-frame-pick" aria-pressed={page.frame === frame} onclick={() => (page.frame = frame)}>
					<span class="pp-portrait" data-frame={frame} aria-hidden="true"><span class="pop-av"><span class="pop-av__stamp"></span></span></span>
					<span>{$_(`ppage.frame_${frame}`)}</span>
				</button>
			{/each}
		</div>
	</fieldset>

	<fieldset class="pp-field">
		<legend>{$_('ppage.stickers')} <small>{page.stickers.length} / {MAX.stickers}</small></legend>
		<div class="pp-stuck">
			{#each page.stickers as sticker, i (i)}
				<button type="button" aria-label={$_('ppage.sticker_remove', { values: { sticker } })} title={$_('ppage.sticker_remove', { values: { sticker } })} onclick={() => page.stickers.splice(i, 1)}>{sticker}</button>
			{/each}
			<button type="button" class="w-btn w-btn--sm" aria-expanded={picking} onclick={() => (picking = !picking)}><Icon name={picking ? 'chevUp' : 'smilePlus'} size={14} />{picking ? $_('ppage.stickers_done') : $_('ppage.stickers_pick')}</button>
			{#if page.stickers.length}<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={() => (page.scatter = (page.scatter % 9999) + 1)}><Icon name="refresh" size={14} />{$_('ppage.sticker_scatter')}</button>{/if}
		</div>
		{#if picking}
			<div class="pp-quick">
				{#each QUICK as sticker (sticker)}<button type="button" disabled={full} aria-label={$_('ppage.sticker_add', { values: { sticker } })} onclick={() => stick(sticker)}>{sticker}</button>{/each}
				<input class="w-field" type="text" disabled={full} value={typed} aria-label={$_('ppage.sticker_type')} placeholder={$_('ppage.sticker_type')} oninput={(event) => { type(event.currentTarget.value); event.currentTarget.value = typed; }} />
			</div>
		{/if}
	</fieldset>
</section>

{#snippet own()}
	<button type="button" class="pp-swatch pp-swatch--own" aria-pressed={!page.look} onclick={() => (page.look = '')}>
		<span class="pp-swatch__art" aria-hidden="true"><Icon name="user" size={18} /></span>
		<span class="pp-swatch__name">{$_('ppage.look_visitor')}</span>
	</button>
{/snippet}
