<script lang="ts">
	/*
		A group's picture: its own if it has one, else two of the people in it, else its initial.
		People are drawn with their identity stamp (§7.12), as everywhere else.
	*/
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { currentUser } from '$lib/socket';
	import type { Channel, User } from '$lib/socket';
	import { mediaUrl } from '$lib/mediaUrl';
	import { inkFor } from '$lib/theme/identity';

	let { channel, size = 36 }: { channel: Channel; size?: number } = $props();

	const people = $derived.by((): User[] => {
		const everyone = channel.memberUsers ?? [];
		const me = $currentUser;
		const others = everyone.filter((user) => !me || (user.id !== me.id && !(me.dbUserId && user.dbUserId === me.dbUserId)));
		return (others.length > 0 ? others : everyone).slice(0, 2);
	});
	const initial = $derived((channel.name?.trim().charAt(0) || '#').toUpperCase());
</script>

{#snippet stamp(user: User)}
	<span class="stamp" style={$inkFor(user.roleColor || user.color)}>
		{#if user.profilePicture}<img src={mediaUrl(user.profilePicture)} alt="" />{:else}{user.username.charAt(0).toUpperCase()}{/if}
	</span>
{/snippet}

<span class="group-avatar" class:pair={!channel.avatar && people.length > 1} style:--size="{size}px" role="img" aria-label={channel.name}>
	{#if channel.avatar}
		<img src={shownUrl(channel.avatar)} alt="" />
	{:else if people.length > 1}
		{@render stamp(people[0])}
		{@render stamp(people[1])}
	{:else if people.length === 1}
		{@render stamp(people[0])}
	{:else}
		<span class="stamp">{initial}</span>
	{/if}
</span>

<style>
	.group-avatar {
		--one: var(--size);
		position: relative;
		display: block;
		flex: none;
		width: var(--size);
		height: var(--size);
	}
	.pair {
		--one: calc(var(--size) * 0.68);
	}
	img {
		display: block;
		width: 100%;
		height: 100%;
		border-radius: var(--w-avr, 50%);
		object-fit: cover;
	}
	.stamp {
		display: grid;
		place-items: center;
		width: var(--one);
		height: var(--one);
		border-radius: var(--w-avr, 50%);
		background: var(--disc, var(--w-raise));
		color: var(--on, var(--w-text));
		font: 600 calc(var(--one) * 0.46) / 1 var(--w-serif);
	}
	.pair .stamp {
		position: absolute;
		top: 0;
		left: 0;
	}
	/* The second person sits in front; the ring is cut from the front one so it works on any row. */
	.pair .stamp + .stamp {
		inset: auto 0 0 auto;
	}
	.pair .stamp:first-child {
		mask: radial-gradient(circle calc(var(--one) / 2 + 2px) at calc(var(--size) - var(--one) / 2) calc(var(--size) - var(--one) / 2), transparent 98%, black);
	}
</style>
