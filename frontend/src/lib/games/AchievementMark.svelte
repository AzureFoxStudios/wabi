<!-- The picture of an achievement, from this server, or a plain medal when there is none. -->
<script lang="ts">
	import Icon from '$lib/components/ui/Icon.svelte';
	import { achievementPicture } from '$lib/games/art';

	let { app, icon, size = 44 }: { app: number; icon: string; size?: number } = $props();
	let src = $state<string | null>(null);
	$effect(() => {
		let wanted = true;
		src = null;
		void achievementPicture(app, icon).then((url) => { if (wanted) src = url; });
		return () => { wanted = false; };
	});
</script>

<span class="pp-mark" style:width="{size}px" style:height="{size}px" aria-hidden="true">
	{#if src}<img {src} alt="" draggable="false" onerror={() => (src = null)} />{:else}<Icon name="star" size={size / 2} />{/if}
</span>
