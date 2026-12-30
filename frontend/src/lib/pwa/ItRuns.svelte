<!--
	Stands behind a screen and tells the worker that this version of Wabi runs. A screen that breaks
	while it is drawn never gets here, and one that takes the page down with it does not last.
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import { tellWorkerItStarted } from './offlineCopy';

	onMount(() => {
		const timer = setTimeout(tellWorkerItStarted, 1500);
		return () => clearTimeout(timer);
	});
</script>
