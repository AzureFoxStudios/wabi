<!-- The cover of a game: drawn from its key at once, and the real one over it when this server has it. -->
<script lang="ts">
	import { coverPicture } from './art';
	import { gameCover } from './cover';

	let { key, title, real = $bindable(false) }: { key: string; title: string; /** The real cover is up; it has the title on it. */ real?: boolean } = $props();
	let src = $state<string | null>(null);
	$effect(() => {
		let wanted = true;
		src = null; real = false;
		void coverPicture(key).then((url) => { if (wanted) src = url; });
		return () => { wanted = false; };
	});
</script>

<span class="game-cover" style:background={gameCover(key || title)}>
	{#if src}<img {src} alt="" draggable="false" onload={() => (real = true)} onerror={() => { src = null; real = false; }} />{/if}
</span>

<style>
	.game-cover {
		position: absolute;
		inset: 0;
		overflow: hidden;
		border-radius: inherit;
	}
	img {
		display: block;
		width: 100%;
		height: 100%;
		object-fit: cover;
	}
</style>
