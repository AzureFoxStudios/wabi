<script lang="ts">
	/** Admin › Storage: are the files of a deleted message erased too? Only the owner changes it; admins see it. */
	import { _ } from '$lib/i18n';
	import { currentUser } from '$lib/socket';
	import { eraseDeletedFiles } from '$lib/policySwitches';
	import PolicySwitchRow from './PolicySwitchRow.svelte';
</script>

<PolicySwitchRow
	id="erase-deleted-files"
	store={eraseDeletedFiles}
	label={$_('erase_files.label')}
	hint={$_('erase_files.hint')}
	now={(on) => $_(on ? 'erase_files.on' : 'erase_files.off')}
	warning={$_('erase_files.warning')}
	askPassword
	canChange={$currentUser?.highestRole?.toLowerCase() === 'owner'}
/>
