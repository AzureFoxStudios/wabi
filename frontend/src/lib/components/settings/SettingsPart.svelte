<!-- One part of a long Settings page. A part that is not open stays mounted, so nothing typed there is lost. -->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import { openPartId, type SettingsTab } from './settingsFrame';
	import { onReveal, openedParts, openPart } from './settingsParts';

	let { page, part, children }: { page: SettingsTab; part: string; children: Snippet } = $props();
	const open = $derived(openPartId(page, $openedParts) === part);
</script>

<div class="settings-part" id="settings-part-{part}" role="tabpanel" aria-labelledby="settings-parttab-{part}" hidden={!open} use:onReveal={() => openPart(page, part)}>
	{@render children()}
</div>
