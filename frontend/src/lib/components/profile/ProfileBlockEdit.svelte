<!--
	The fields of one block while its owner edits the page. ProfilePage draws the frame and the tools around
	it, and has GamePicks and BadgesEdit for the two blocks that need more than their own words.
-->
<script lang="ts">
	import Icon from '$lib/components/ui/Icon.svelte';
	import type { IconName } from '$lib/components/ui/icons';
	import Select from '$lib/components/ui/Select.svelte';
	import ProfileMedia from '$lib/components/ProfileMedia.svelte';
	import { _ } from '$lib/i18n';
	import { mediaUrl } from '$lib/mediaUrl';
	import { DOINGS, HELLO_WORDS, PAGE_LIMITS as MAX, PLAY_WORDS, type Doing, type PageBlock } from '$lib/profilePage/model';
	import { PICTURE_TYPES, uploadPagePicture } from '$lib/profilePage/upload';

	let { block = $bindable(), badLink = -1 }: { block: PageBlock; badLink?: number } = $props();
	const uid = $props.id();
	const ICONS: Record<Doing, IconName> = { playing: 'gamepad', listening: 'headphones', watching: 'eye', reading: 'bookOpen', making: 'pencil', learning: 'star' };
	let picker = $state<HTMLInputElement | null>(null);
	let sending = $state(0), refused = $state('');

	// A list keeps one empty line at its end to write in, up to its limit.
	const rows = $derived([...block.rows, ...(block.rows.length < MAX.rows ? [{ doing: DOINGS[block.rows.length % DOINGS.length], text: '' }] : [])]);
	const items = $derived([...block.items, ...(block.items.length < MAX.items ? [''] : [])]);
	const links = $derived([...block.links, ...(block.links.length < MAX.links ? [{ label: '', url: '' }] : [])]);
	const words = $derived(block.type === 'play' ? PLAY_WORDS : HELLO_WORDS);

	function setRow(index: number, patch: Partial<{ doing: Doing; text: string }>) {
		block.rows[index] = { ...rows[index], ...patch };
	}
	function setLink(index: number, patch: Partial<{ label: string; url: string }>) {
		block.links[index] = { ...links[index], ...patch };
	}
	function toggle(word: string) {
		block.styles = block.styles.includes(word) ? block.styles.filter((style) => style !== word) : [...block.styles, word];
	}
	async function add(files: FileList | null) {
		refused = '';
		const wanted = [...(files ?? [])].slice(0, MAX.pictures - block.pictures.length);
		sending = wanted.length;
		for (const file of wanted) {
			const answer = await uploadPagePicture(file);
			if ('url' in answer) block.pictures.push({ url: answer.url, alt: '' });
			else refused = $_(`ppage.upload_${answer.refused}`);
			sending--;
		}
		if (picker) picker.value = '';
	}
</script>

{#if block.type === 'about'}
	<label class="pp-field">
		<span class="pp-sr">{$_('ppage.type_about')}</span>
		<textarea class="w-field" rows="5" maxlength={MAX.about} bind:value={block.text} placeholder={$_('ppage.about_hint')}></textarea>
	</label>
{:else if block.type === 'quote'}
	<label class="pp-field">
		<span class="pp-sr">{$_('ppage.type_quote')}</span>
		<textarea class="w-field" rows="3" maxlength={MAX.short} bind:value={block.text} placeholder={$_('ppage.quote_hint')}></textarea>
	</label>
	<label class="pp-field"><span>{$_('ppage.quote_by')}</span><input class="w-field" type="text" maxlength={MAX.by} bind:value={block.by} /></label>
{:else if block.type === 'now'}
	<ul class="pp-lines">
		{#each rows as row, i (i)}
			<li>
				<Select ariaLabel={$_('ppage.doing')} options={DOINGS.map((doing) => ({ value: doing, label: $_(`ppage.doing_${doing}`), icon: ICONS[doing] }))} value={row.doing} onchange={(doing) => setRow(i, { doing: doing as Doing })} />
				<input class="w-field" type="text" maxlength={MAX.line} value={row.text} aria-label={$_(`ppage.doing_${row.doing}`)} placeholder={$_(`ppage.doing_${row.doing}_hint`)} oninput={(event) => setRow(i, { text: event.currentTarget.value })} />
			</li>
		{/each}
	</ul>
{:else if block.type === 'top'}
	<ol class="pp-lines pp-lines--top">
		{#each items as item, i (i)}
			<li><span aria-hidden="true">{i + 1}</span><input class="w-field" type="text" maxlength={MAX.line} value={item} aria-label={$_('ppage.top_nr', { values: { number: i + 1 } })} placeholder={i ? '' : $_('ppage.top_hint')} oninput={(event) => (block.items[i] = event.currentTarget.value)} /></li>
		{/each}
	</ol>
{:else if block.type === 'links'}
	<ul class="pp-lines pp-lines--links">
		{#each links as link, i (i)}
			<li>
				<input class="w-field" type="text" maxlength={MAX.label} value={link.label} aria-label={$_('ppage.link_label')} placeholder={$_('ppage.link_label')} oninput={(event) => setLink(i, { label: event.currentTarget.value })} />
				<input class="w-field" type="url" inputmode="url" maxlength={MAX.url} value={link.url} aria-label={$_('ppage.link_url')} placeholder="https://" aria-invalid={badLink === i} aria-describedby={badLink === i ? `${uid}-bad` : undefined} oninput={(event) => setLink(i, { url: event.currentTarget.value })} />
			</li>
		{/each}
	</ul>
	{#if badLink >= 0}<p class="w-field-error" id="{uid}-bad" role="alert"><Icon name="alert" size={14} />{$_('ppage.link_bad')}</p>{/if}
{:else if block.type === 'pictures'}
	{#if block.pictures.length}
		<ul class="pp-lines pp-lines--pictures">
			{#each block.pictures as picture, i (picture.url)}
				<li>
					<ProfileMedia src={mediaUrl(picture.url)} alt="" decorative />
					<input class="w-field" type="text" maxlength={MAX.alt} bind:value={block.pictures[i].alt} aria-label={$_('ppage.picture_alt')} placeholder={$_('ppage.picture_alt')} />
					<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('ppage.picture_remove', { values: { number: i + 1 } })} onclick={() => block.pictures.splice(i, 1)}><Icon name="x" size={16} /></button>
				</li>
			{/each}
		</ul>
	{/if}
	<input bind:this={picker} type="file" accept={PICTURE_TYPES} multiple hidden onchange={(event) => add(event.currentTarget.files)} />
	<button type="button" class="w-btn w-btn--sm" disabled={sending > 0 || block.pictures.length >= MAX.pictures} aria-busy={sending > 0} onclick={() => picker?.click()}>
		<Icon name="image" size={14} />{sending ? $_('ppage.uploading') : $_('ppage.pictures_add')}
	</button>
	{#if refused}<p class="w-field-error" role="alert"><Icon name="alert" size={14} />{refused}</p>{/if}
{:else}
	<!-- Their own words first. The suggestions stay faint until one is picked. -->
	<label class="pp-field">
		{#if block.type === 'hello'}<span>{$_('ppage.hello_more')}</span>{:else}<span class="pp-sr">{$_('ppage.type_play')}</span>{/if}
		<textarea class="w-field" rows="2" maxlength={MAX.short} bind:value={block.text} placeholder={block.type === 'hello' ? $_('ppage.hello_more_hint') : ''}></textarea>
	</label>
	<div class="pp-words pp-words--pick" role="group" aria-label={$_('ppage.suggestions')}>
		{#each words as word (word)}
			<button type="button" aria-pressed={block.styles.includes(word)} onclick={() => toggle(word)}>{$_(`ppage.${block.type}_${word}`)}</button>
		{/each}
	</div>
{/if}
