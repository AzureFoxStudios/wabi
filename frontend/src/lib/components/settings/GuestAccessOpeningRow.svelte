<script lang="ts">
	/** Settings › Admin › Who can join: may admins let guests in? Only the owner changes it; admins see it. */
	import { _ } from '$lib/i18n';
	import { guestAccessOpening } from '$lib/policySwitches';
	import PolicySwitchRow from '../admin/PolicySwitchRow.svelte';

	let { owner }: { owner: boolean } = $props();
</script>

<div class="row">
<PolicySwitchRow
	id="guest-access-opening"
	store={guestAccessOpening}
	label={$_('ast.guest_opening_label')}
	hint={$_('ast.guest_opening_hint')}
	canChange={owner}
/>
</div>

<style>
	.row { margin: 14px 0; }
</style>
