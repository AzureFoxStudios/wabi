<!-- One small form over the code workspace: the shared dialog, with the fields laid out for it. -->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import BaseModal from '../BaseModal.svelte';
	let { title, onClose, busy = false, children, footer }: { title: string; onClose: () => void; busy?: boolean; children: Snippet; footer: Snippet } = $props();
</script>

<BaseModal isOpen {title} size="sm" padded onClose={() => { if (!busy) onClose(); }} closeOnScrim={!busy}>
	<div class="lore-form">{@render children()}</div>
	<footer class="w-dialog__foot" slot="footer">{@render footer()}</footer>
</BaseModal>

<style>
	.lore-form { display: grid; gap: 16px; padding-bottom: 20px; }
	.lore-form :global(> p) { margin: 0; color: var(--w-mute); font: var(--w-t-ui); overflow-wrap: anywhere; }
	.lore-form :global(> p strong) { color: var(--w-text); }
	.lore-form :global(> form) { display: grid; gap: 16px; }
	.lore-form :global(> label), .lore-form :global(> form > label) { display: grid; gap: 6px; font: var(--w-t-label); }
	.lore-form :global(> label .w-select) { justify-content: space-between; height: 40px; }
	.lore-form :global(> .w-seg) { justify-self: start; }
	.lore-form :global(textarea.w-field) { min-height: 140px; font: var(--w-t-mono); }
</style>
