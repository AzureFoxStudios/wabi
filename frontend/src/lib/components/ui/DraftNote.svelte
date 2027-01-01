<!-- Beside the buttons of a form: whether what is typed would survive a reload. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	let { kept }: { kept: boolean } = $props();
</script>

<span class="draft-note" title={$_(kept ? 'drafts.kept_hint' : 'drafts.only_open_hint')}>{$_(kept ? 'locality.draft_kept' : 'drafts.only_open')}</span>

<style>
	.draft-note { color: var(--w-mute); font: var(--w-t-small); }
</style>
