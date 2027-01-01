<!-- A face of Night Crew. Until the picture is there, and for Leo, it is the first letter. -->
<script lang="ts">
	import { CREW, type Who } from './crew';

	let { who, size = 32, talks = false }: { who: Who; size?: number | string; talks?: boolean } = $props();
	const person: { name: string; face?: number } = $derived(CREW[who]);
</script>

<span class="face" class:talks class:bare={person.face === undefined} style:--size={typeof size === 'number' ? `${size}px` : size} style:--at={person.face} aria-hidden="true"><b>{person.name[0]}</b></span>

<style>
	.face {
		position: relative;
		display: grid;
		flex: none;
		place-items: center;
		width: var(--size);
		aspect-ratio: 1;
		overflow: hidden;
		border-radius: 50%;
		background: var(--w-raise);
		transition: box-shadow 0.25s;
	}
	b {
		color: var(--w-mute);
		font: 600 14px / 1 var(--w-serif);
	}
	.face:not(.bare)::after {
		content: '';
		position: absolute;
		inset: 0;
		background: url('./pictures/crew.webp') calc(var(--at) * 100% / 6) 0 / 700% 100% no-repeat;
	}
	.bare {
		background: color-mix(in srgb, var(--w-accent) 24%, var(--w-raise));
	}
	.bare b {
		color: var(--w-text);
	}
	.talks {
		box-shadow: 0 0 0 2px var(--w-bg), 0 0 0 4px var(--w-online);
	}
</style>
