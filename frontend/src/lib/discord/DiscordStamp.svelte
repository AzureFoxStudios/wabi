<!-- A Discord server's or person's picture, or their letters while there is none (or no connection). -->
<script lang="ts">
	import { guildInitials } from './discordLinks';

	let { name, src, size = 32, round = false }: { name: string; src: string | null; size?: number; round?: boolean } = $props();
	let broken = $state<string | null>(null);
</script>

<span class="stamp" class:round style:--stamp="{size}px" aria-hidden="true">
	{#if src && broken !== src}
		<img {src} alt="" width={size} height={size} loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror={() => (broken = src)} />
	{:else}
		{guildInitials(name)}
	{/if}
</span>

<style>
	.stamp {
		flex: none;
		display: grid;
		place-items: center;
		box-sizing: border-box;
		width: var(--stamp);
		height: var(--stamp);
		overflow: hidden;
		border-radius: calc(var(--stamp) * 0.26);
		background: var(--w-raise);
		color: var(--w-text);
		font-family: var(--w-serif);
		font-size: calc(var(--stamp) * 0.38);
		font-weight: 600;
		line-height: 1;
	}
	.stamp.round {
		border-radius: 50%;
	}
	.stamp img {
		width: 100%;
		height: 100%;
		object-fit: cover;
	}
</style>
