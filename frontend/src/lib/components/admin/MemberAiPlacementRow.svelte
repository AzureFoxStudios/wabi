<script lang="ts">
	/** Server Center › AI and bots: may members let their own AI into rooms? Only the owner changes it; admins see it. */
	import { _ } from '$lib/i18n';
	import { currentUser } from '$lib/socket';
	import { memberAiPlacement } from '$lib/policySwitches';
	import PolicySwitchRow from './PolicySwitchRow.svelte';
</script>

<div class="row">
<PolicySwitchRow
	id="member-ai-placement"
	store={memberAiPlacement}
	label={$_('rules_overview.rule_member_ai_placement')}
	hint={$_('member_ai_placement.hint')}
	askPassword
	canChange={$currentUser?.highestRole?.toLowerCase() === 'owner'}
/>
</div>

<style>
	.row { margin-bottom: 18px; }
</style>
