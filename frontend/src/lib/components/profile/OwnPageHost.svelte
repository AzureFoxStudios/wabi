<!-- Your own full profile, opened from somewhere that is not a name to click on (Settings). -->
<script lang="ts">
	import { currentUser } from '$lib/presenceIdentity';
	import { ownPageRequest } from '$lib/profilePage/client';
	let Profile = $state<typeof import('$lib/components/UserPopoutImpl.svelte').default | null>(null);
	$effect(() => {
		if ($ownPageRequest && !Profile) void import('$lib/components/UserPopoutImpl.svelte').then((module) => (Profile = module.default), () => ownPageRequest.set(null));
	});
</script>

{#if $ownPageRequest && $currentUser && Profile}
	<Profile user={$currentUser} isOpen isOwnProfile startExpanded startEditing={$ownPageRequest.edit} on:close={() => ownPageRequest.set(null)} />
{/if}
