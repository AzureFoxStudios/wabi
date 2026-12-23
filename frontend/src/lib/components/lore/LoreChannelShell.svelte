<script lang="ts">
	import { onMount } from 'svelte';
	import { currentChannel, currentUser, channels } from '$lib/socket';
	import { switchChannel } from '$lib/channelStore';
	import { activeServerUrl } from '$lib/serverUrl';
	import { getApiBase } from '$lib/api/utils';
	import { getStoredDbUserId, onAuthSessionCleared } from '$lib/authSession';
	import { _ } from '$lib/i18n';
	import EmptyState from '$lib/components/ui/EmptyState.svelte';
	import LoreProjectWorkspace from './LoreProjectWorkspace.svelte';

	let { channelKey, projectPicker = false, compactHeader = false }: { channelKey?: string; projectPicker?: boolean; compactHeader?: boolean } = $props();
	let sessionEpoch = $state(0);
	let remembered = $state<string | null>(null);
	let projects = $derived($channels.filter(channel => (channel.type as string) === 'lore'));
	let requested = $derived(channelKey ?? $currentChannel);
	let chosen = $derived(projects.find(channel => channel.id === requested) ??
		(projectPicker ? projects.find(channel => channel.id === remembered) ?? projects[0] : undefined));
	let server = $derived.by(() => { void $activeServerUrl; return getApiBase(); });
	let account = $derived.by(() => { void $currentUser; return String(getStoredDbUserId(server) ?? ''); });
	let context = $derived(JSON.stringify([server, account, sessionEpoch, chosen?.id]));
	onMount(() => {
		try { remembered = localStorage.getItem('wabi:lastLoreChannelId'); } catch { /* Storage can be disabled. */ }
		return onAuthSessionCleared(() => { sessionEpoch++; });
	});
	function select(id: string) {
		remembered = id;
		try { localStorage.setItem('wabi:lastLoreChannelId', id); } catch { /* Session selection still works. */ }
		switchChannel(id);
	}
</script>

{#if chosen}
	{#key context}
		<LoreProjectWorkspace {compactHeader} channelKey={chosen.id} projectName={chosen.name} serverUrl={server} accountId={account}
			roleName={$currentUser?.highestRole ?? ''} projects={projectPicker ? projects : []}
			onSelectProject={projectPicker ? select : undefined} />
	{/key}
{:else}
	<div class="none"><EmptyState icon="box" title={$_('lore_project.none_title')} text={$_('lore_project.none_text')} action={$_('lore_project.none_action')} onaction={() => window.dispatchEvent(new CustomEvent('wabi:create-channel', { detail: { type: 'lore' } }))} /></div>
{/if}

<style>
	.none { padding: 32px var(--w-gutter); }
</style>
