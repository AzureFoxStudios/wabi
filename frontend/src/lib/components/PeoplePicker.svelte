<script lang="ts">
	import { directoryNavigation } from '$lib/suggestions/directory';
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { users, serverMembers, currentUser } from '$lib/socket';
	import { listedMembers } from '$lib/guestMemberVisibility';
	import type { User } from '$lib/socket-types';
	import { buildDmDirectoryUsers, getDmDirectoryKey } from '$lib/dmUserDirectory';
	import { mediaUrl } from '$lib/mediaUrl';
	import { inkFor } from '$lib/theme/identity';
	import ProfileName from './ProfileName.svelte';
	import ProfileMedia from './ProfileMedia.svelte';
	import Icon from './ui/Icon.svelte';

	const directoryKeys = directoryNavigation(true);

	interface Props {
		onselect: (person: User) => void;
		onclose: () => void;
	}
	let { onselect, onclose }: Props = $props();

	let search = $state('');
	let field = $state<HTMLInputElement>();
	const people = $derived(buildDmDirectoryUsers({ onlineUsers: $users || [], serverMembers: listedMembers($serverMembers || []), currentUser: $currentUser, searchQuery: search }));

	onMount(() => field?.focus());
</script>

<svelte:window onkeydown={(event) => { if (event.key === 'Escape' && !event.defaultPrevented) onclose(); }} />

<div class="people-picker" role="group" aria-label={$_('people_picker.label')}>
	<label class="w-field">
		<Icon name="search" size={16} />
		<input
			bind:this={field} use:directoryKeys.field
			type="search"
			bind:value={search}
			placeholder={$_('people_picker.search')}
			aria-label={$_('people_picker.search')}
			autocomplete="off"
			spellcheck="false"
		/>
	</label>
	<div class="people" use:directoryKeys.list>
		{#each people as person (getDmDirectoryKey(person))}
			<button type="button" onclick={() => onselect(person)}>
				<span class="stamp" style={$inkFor(person.color)}>
					{#if person.profilePicture}<ProfileMedia src={mediaUrl(person.profilePicture)} decorative />{:else}{(person.handle || person.username || '?')[0].toUpperCase()}{/if}
				</span>
				<span class="name"><ProfileName username={person.username || person.handle || ''} font={person.usernameFont} color={person.color} /></span>
				{#if person.handle && person.handle !== person.username}<span class="handle">@{person.handle}</span>{/if}
			</button>
		{:else}
			<p>{$_('people_picker.no_results')}</p>
		{/each}
	</div>
</div>

<style>
	.people-picker {
		display: grid;
		gap: 6px;
		min-width: 0;
	}
	.w-field input {
		flex: 1;
		min-width: 0;
		padding: 0;
		border: 0;
		background: none;
		color: inherit;
		font: inherit;
		outline: none;
		appearance: none;
	}
	.people {
		max-height: 264px;
		overflow-y: auto;
	}
	button {
		display: flex;
		align-items: center;
		gap: 10px;
		width: 100%;
		min-height: 44px;
		padding: 0 8px;
		border: 0;
		border-radius: var(--radius-md);
		background: none;
		color: var(--w-text);
		text-align: left;
		cursor: pointer;
	}
	button:hover {
		background: var(--w-raise);
	}
	button:focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: -2px;
	}
	.stamp {
		display: grid;
		flex: none;
		place-items: center;
		width: 28px;
		height: 28px;
		overflow: hidden;
		border-radius: var(--w-avr);
		background: var(--disc, var(--w-raise));
		color: var(--on, var(--w-text));
		font: 600 calc(12px * var(--w-fs)) / 1 var(--w-serif);
	}
	.stamp :global(:is(img, canvas, video)) {
		width: 100%;
		height: 100%;
		object-fit: cover;
	}
	.name {
		min-width: 0;
		overflow: hidden;
		font: var(--w-t-label);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.handle {
		flex: none;
		color: var(--w-faint);
		font: var(--w-t-mono);
	}
	p {
		margin: 0;
		padding: 10px 8px;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
</style>
