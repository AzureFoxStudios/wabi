<!-- The rooms a new place begins with. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import type { StarterChannel } from '$lib/api/auth';

	let { rooms = $bindable(), disabled = false }: { rooms: StarterChannel[]; disabled?: boolean } = $props();
	const LAYOUTS = {
		basic: [{ name: 'general', kind: 'text' }, { name: 'general', kind: 'voice' }],
		project: [{ name: 'general', kind: 'text' }, { name: 'updates', kind: 'text' }, { name: 'planning', kind: 'text' }, { name: 'voice', kind: 'voice' }],
		community: [{ name: 'general', kind: 'text' }, { name: 'announcements', kind: 'text' }, { name: 'introductions', kind: 'text' }, { name: 'voice', kind: 'voice' }],
		blank: []
	} satisfies Record<string, StarterChannel[]>;
	let layout = $state<keyof typeof LAYOUTS>('basic');

	function choose(value: keyof typeof LAYOUTS) {
		layout = value;
		rooms = LAYOUTS[value].map((room) => ({ ...room }));
	}
</script>

<label class="w-label" for="host-starter-layout">{$_('host_page.starting_channels')}</label>
<select class="w-field" id="host-starter-layout" value={layout} onchange={(event) => choose(event.currentTarget.value as keyof typeof LAYOUTS)} {disabled}>
	<option value="basic">{$_('host_page.layout_basic')}</option><option value="project">{$_('host_page.layout_project')}</option>
	<option value="community">{$_('host_page.layout_community')}</option><option value="blank">{$_('host_page.layout_blank')}</option>
</select>
{#each rooms as room, index (index)}
	<div class="starter-channel-row">
		<select class="w-field" bind:value={room.kind} aria-label={$_('host_page.room_type')} {disabled}><option value="text">{$_('host_page.text')}</option><option value="voice">{$_('host_page.voice')}</option></select>
		<input class="w-field" bind:value={room.name} aria-label={$_('host_page.room_name')} maxlength="40" {disabled} />
		<button type="button" class="w-btn" onclick={() => (rooms = rooms.filter((_, item) => item !== index))} {disabled}>{$_('host_page.remove')}</button>
	</div>
{/each}
{#if rooms.length < 12}<button type="button" class="w-btn" onclick={() => (rooms = [...rooms, { name: '', kind: 'text' }])} {disabled}>{$_('host_page.add_room')}</button>{/if}
