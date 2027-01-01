<!-- Record, in the call bar and in the bar of a minimized call: opens two rows, with pictures or sound
     only; while it runs the same key stops it. On a phone Record is a row in More instead. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { DOCK_MENU_GAP } from '$lib/callShell';
	import { recordMenuItems } from '$lib/callRecordMenu';
	import { callRecordingAbility, callRecordingState, pressRecord } from '$lib/callRecording';
	import Icon from './ui/Icon.svelte';
	import Menu from './ui/Menu.svelte';
	import Tooltip from './ui/Tooltip.svelte';

	let { class: look = '' }: { class?: string } = $props();
	const on = $derived($callRecordingState.status === 'recording' || $callRecordingState.starting);
	const saving = $derived($callRecordingState.status === 'saving');
	const items = $derived(recordMenuItems($_, { ...$callRecordingState, ...$callRecordingAbility }, (mode) => void pressRecord(mode)));
</script>

<Tooltip text={on ? $_('recording.stop') : $_('recording.record')} placement="top">
	{#if on || saving}
		<button type="button" class="w-ibtn record-key {look}" aria-label={$_('recording.record')} aria-pressed={on} disabled={saving} onclick={() => void pressRecord()}><Icon name="record" /></button>
	{:else}
		<Menu {items} label={$_('recording.menu')} triggerLabel={$_('recording.record')} class="w-ibtn record-key {look}" gap={DOCK_MENU_GAP}><Icon name="record" /></Menu>
	{/if}
</Tooltip>
