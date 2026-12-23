<script lang="ts">
	/** Admin › Storage: may bots fetch a file by its fingerprint? Only the owner changes it; admins see it. */
	import { _ } from '$lib/i18n';
	import { currentUser } from '$lib/socket';
	import { botBlobDownloads } from '$lib/policySwitches';
	import PolicySwitchRow from './PolicySwitchRow.svelte';
</script>

<div class="row">
<PolicySwitchRow
	id="bot-blob-downloads"
	store={botBlobDownloads}
	label={$_('rules_overview.rule_bot_blob_downloads')}
	hint={$_('bot_blob.hint')}
	warning={$_('bot_blob.warning')}
	askPassword
	canChange={$currentUser?.highestRole?.toLowerCase() === 'owner'}
/>
</div>

<style>
	.row { margin: 14px 0; }
</style>
