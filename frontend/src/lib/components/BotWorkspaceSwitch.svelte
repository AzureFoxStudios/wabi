<!--
	"Let bots change things in this chat": one row, in Group settings and in the panel a DM with a
	bot opens. The value is the server's (lib/dm/botWorkspaceToggle.ts). Off, loading and
	unreadable all look switched off; only a value the server sent can be changed.
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import Switch from '$lib/components/ui/Switch.svelte';
	import type { ServerSetting } from '$lib/serverSetting';

	let { setting, id = 'bot-workspace' }: { setting: ServerSetting<boolean>; id?: string } = $props();
	// The kit switch flips itself; a refused change has to flip it back.
	let shown = $state(false);
	$effect(() => { shown = $setting.value === true; });

	async function change(allowed: boolean) {
		await setting.save(allowed);
		shown = $setting.value === true;
	}
</script>

<div class="bot-switch">
	<div class="bot-switch__text">
		<p class="bot-switch__label" id="{id}-label">{$_('bot_workspace.label')}</p>
		<p class="bot-switch__hint" id="{id}-hint">{$_('bot_workspace.hint')}</p>
		{#if $setting.state === 'unavailable'}
			<p class="bot-switch__error" role="alert">{$_('bot_workspace.load_error')}</p>
		{:else if $setting.saveFailed}
			<p class="bot-switch__error" role="alert">{$_('bot_workspace.save_error')}</p>
		{/if}
	</div>
	<Switch labelledby="{id}-label" describedby="{id}-hint" bind:checked={shown} disabled={$setting.state !== 'ready'} onchange={(allowed) => void change(allowed)} />
</div>

<style>
	.bot-switch { display: flex; align-items: flex-start; justify-content: space-between; gap: 0.75rem; }
	.bot-switch__text { min-width: 0; }
	.bot-switch p { margin: 0; overflow-wrap: anywhere; }
	.bot-switch__label { color: var(--text-primary); font-size: 0.85rem; font-weight: 600; }
	.bot-switch__hint { margin-top: 0.25rem !important; color: var(--text-secondary); font-size: 0.8rem; line-height: 1.45; }
	.bot-switch__error { margin-top: 0.25rem !important; color: var(--color-danger); font-size: 0.8rem; }
</style>
