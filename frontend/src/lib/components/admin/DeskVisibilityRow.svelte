<script lang="ts">
	/** Admin › Branding, Reference Desk: may people who are not signed in read it? It saves at once,
	 *  apart from the Publish button. */
	import { _ } from '$lib/i18n';
	import { deskVisibility } from '$lib/policySwitches';
	import PolicySwitchRow from './PolicySwitchRow.svelte';
</script>

<PolicySwitchRow
	id="desk-visibility"
	store={deskVisibility}
	label={$_('fmp.desk_visibility_label')}
	hint={$_('fmp.desk_visibility_hint')}
	now={(on) => $_(on ? 'fmp.desk_visibility_on' : 'fmp.desk_visibility_off')}
	canChange={true}
/>
