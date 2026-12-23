<!--
	Stands where the desktop app cannot show a player, a page or a drawing (desktopEmbeds.ts).
	`href` opens in the person's own browser; `file` offers to save it as well.
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { isUploadAddress, openUploadAndTell } from '$lib/openUpload';
	import Notice from './ui/Notice.svelte';

	interface Props {
		/** What is not shown: "YouTube", "example.com", or a kind of file, "STEP". */
		name: string;
		/** A web address. */
		href: string;
		/** A file that is not shown here, with the community it belongs to as `href`. */
		file?: string;
		fileName?: string;
	}
	let { name, href, file, fileName }: Props = $props();

	// A page in Glance can be a file of the community: its address does not go to the browser.
	const upload = $derived.by(() => { 
		try { if (isUploadAddress(new URL(href))) return href; } catch { /* not an address */ }
		// A file picked on this computer needs no saving.
		return file && /^https?:/i.test(file) ? file : undefined;
	});
</script>

<Notice
	tone="info"
	class="embed-notice"
	title={$_(file ? 'embed_notice.file_title' : 'embed_notice.title', { values: { name } })}
	text={$_(file ? 'embed_notice.file_text' : upload ? 'embed_notice.save_text' : 'embed_notice.text')}
>
	{#snippet actions()}
		{#if upload}<button type="button" class="w-btn w-btn--sm" onclick={() => void openUploadAndTell(upload, { save: true, name: fileName })}>{$_('embed_notice.save')}</button>{/if}
		{#if upload !== href}<a class="w-btn w-btn--sm" data-opens-browser {href} target="_blank" rel="noopener noreferrer">{$_('embed_notice.open')}</a>{/if}
	{/snippet}
</Notice>
