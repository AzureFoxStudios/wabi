<!-- A row of covers to click, for suggestions. -->
<script lang="ts">
	import Icon from '$lib/components/ui/Icon.svelte';
	import { _ } from '$lib/i18n';
	import { COVER_INK } from './cover';
	import GameCover from './GameCover.svelte';
	import type { LibraryGame } from './model';
	import { playedFor } from './playTime';

	let { games, label, chosen = '', add = false, onpick }: {
		games: readonly LibraryGame[]; label: string;
		/** Key of the one that is open. */
		chosen?: string;
		/** A click adds it, and the cover says so. */
		add?: boolean;
		onpick: (game: LibraryGame) => void;
	} = $props();
	let real = $state<Record<string, boolean>>({});
</script>

<ul class="gstrip" aria-label={label} style={COVER_INK}>
	{#each games as game (game.key)}
		{@const hours = playedFor(game.minutes, $_)}
		<li>
			<button type="button" class="gstrip__one" aria-pressed={add ? undefined : chosen === game.key} aria-label={add ? $_('gfind.add', { values: { title: game.title } }) : game.title} title={game.title} onclick={() => onpick(game)}>
				<span class="gstrip__cover">
					<GameCover key={game.key} title={game.title} bind:real={() => real[game.key] ?? false, (up) => (real[game.key] = up)} />
					{#if !real[game.key]}<span class="gstrip__title">{game.title}</span>{/if}
					{#if add}<span class="gstrip__plus"><Icon name="plus" size={14} /></span>{/if}
				</span>
				{#if hours}<small>{hours}</small>{/if}
			</button>
		</li>
	{/each}
</ul>

<style>
	.gstrip {
		display: flex;
		gap: 8px;
		margin: 0;
		padding: 3px 3px 8px;
		overflow-x: auto;
		list-style: none;
		scrollbar-width: thin;
	}
	.gstrip li {
		flex: none;
	}
	.gstrip__one {
		display: grid;
		gap: 4px;
		justify-items: center;
		width: 72px;
		padding: 0;
		border: 0;
		background: none;
		color: var(--w-mute);
		cursor: pointer;
	}
	.gstrip__cover {
		position: relative;
		display: flex;
		align-items: flex-end;
		width: 72px;
		aspect-ratio: 2 / 3;
		overflow: hidden;
		border-radius: calc(8px * var(--w-rs, 1));
	}
	.gstrip__one:is(:hover, :focus-visible) .gstrip__cover {
		outline: 2px solid var(--w-accent);
		outline-offset: 1px;
	}
	.gstrip__one[aria-pressed='true'] .gstrip__cover {
		outline: 3px solid var(--w-accent);
	}
	.gstrip__title {
		position: relative;
		display: -webkit-box;
		padding: 6px;
		overflow: hidden;
		-webkit-box-orient: vertical;
		-webkit-line-clamp: 4;
		line-clamp: 4;
		color: var(--pp-cover-ink);
		font: 600 calc(12px * var(--w-fs)) / 1.2 var(--w-serif);
		text-align: left;
		overflow-wrap: anywhere;
	}
	.gstrip__plus {
		position: absolute;
		inset: 5px 5px auto auto;
		display: grid;
		place-items: center;
		width: 22px;
		height: 22px;
		border-radius: 50%;
		background: var(--pp-cover-ink);
		color: var(--pp-cover-deep);
	}
	.gstrip small {
		font: var(--w-t-small);
	}
</style>
