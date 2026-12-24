<!--
	Stands where the desktop app cannot show a player or a page (desktopEmbeds.ts).
	`href` opens in the person's own browser.
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { isUploadAddress, openUploadAndTell } from '$lib/openUpload';
	import Notice from './ui/Notice.svelte';

	interface Props {
		/** What is not shown: "YouTube" or "example.com". */
		name: string;
		/** A web address. */
		href: string;
	}
	let { name, href }: Props = $props();

	// A page in Glance can be a file of the community: its address does not go to the browser.
	const upload = $derived.by(() => { 
		try { if (isUploadAddress(new URL(href))) return href; } catch { /* not an address */ }
	});
</script>

<Notice
	tone="info"
	class="embed-notice"
	title={$_('embed_notice.title', { values: { name } })}
	text={$_(upload ? 'embed_notice.save_text' : 'embed_notice.text')}
>
	{#snippet actions()}
		{#if upload}<button type="button" class="w-btn w-btn--sm" onclick={() => void openUploadAndTell(upload, { save: true })}>{$_('embed_notice.save')}</button>{/if}
		{#if !upload}<a class="w-btn w-btn--sm" data-opens-browser {href} target="_blank" rel="noopener noreferrer">{$_('embed_notice.open')}</a>{/if}
	{/snippet}
</Notice>
