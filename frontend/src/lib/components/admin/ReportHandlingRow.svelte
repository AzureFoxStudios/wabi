<script lang="ts">
	/** Admin › Moderation: who handles reports. Only the owner changes it; admins see it. */
	import { _ } from '$lib/i18n';
	import { currentUser } from '$lib/socket';
	import { reportHandling } from '$lib/policySwitches';
	import PolicySwitchRow from './PolicySwitchRow.svelte';
</script>

<PolicySwitchRow
	id="report-handling"
	store={reportHandling}
	label={$_('mod.handling_label')}
	hint={$_('mod.handling_desc')}
	canChange={$currentUser?.highestRole?.toLowerCase() === 'owner'}
/>
