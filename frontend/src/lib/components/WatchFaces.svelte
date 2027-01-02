<!-- Who watches, with the picture each has everywhere else. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { mediaUrl } from '$lib/mediaUrl';
	import { inkFor } from '$lib/theme/identity';
	import { getUserByIdentityId, userLookup } from '$lib/userLookupStore';

	let { people, most = 8 }: { people: { userId: string; username: string }[]; most?: number } = $props();

	const faces = $derived(people.map((one) => {
		const user = getUserByIdentityId(one.userId, $userLookup);
		return { id: one.userId, name: user?.username || one.username || $_('watch.someone'), picture: user?.profilePicture, ink: $inkFor(user?.roleColor || user?.color) };
	}));
	// One face more is as wide as "+1".
	const shown = $derived(faces.length > most ? faces.slice(0, most - 1) : faces);
</script>

<ul class="watch-faces" aria-label={$_('watch.who_watches')}>
	{#each shown as face (face.id)}
		<li class="watch-face" style={face.ink} title={face.name}>
			{#if face.picture}<img src={mediaUrl(face.picture)} alt={face.name} />{:else}<span aria-hidden="true">{face.name.charAt(0).toUpperCase()}</span><span class="sr-only">{face.name}</span>{/if}
		</li>
	{/each}
	{#if faces.length > shown.length}
		<li class="watch-face watch-face--more" title={faces.slice(shown.length).map((face) => face.name).join(', ')}>+{faces.length - shown.length}</li>
	{/if}
</ul>

<style>
	.watch-faces {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.watch-face {
		display: grid;
		place-items: center;
		flex: none;
		width: 30px;
		height: 30px;
		border-radius: var(--w-avr, 50%);
		background: var(--disc, var(--w-raise));
		color: var(--on, var(--w-text));
		font: 600 14px / 1 var(--w-serif);
	}
	.watch-face > img {
		display: block;
		width: 100%;
		height: 100%;
		border-radius: inherit;
		object-fit: cover;
	}
	.watch-face--more {
		background: var(--w-raise);
		color: var(--w-mute);
		font: var(--w-t-small);
	}
</style>
