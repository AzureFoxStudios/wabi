<!-- The marks somebody makes on a shared screen, without a call around them: for scripts/whiteboard-small-things-browser-smoke.mjs. -->
<script module lang="ts">
	import { mount, unmount } from 'svelte';
	import type { PresenterOverlayElement } from '$lib/calling/presenterOverlay';
	import PresenterOverlayCanvas from './PresenterOverlayCanvas.svelte';
	import Marks from './PresenterOverlayMarks.fixture.svelte';

	export function overlay(target: HTMLElement, props: { elements: PresenterOverlayElement[]; enabled: boolean }) {
		const marks = mount(Marks, { target, props });
		return { show: marks.show, stop: () => void unmount(marks) };
	}
</script>

<script lang="ts">
	let { elements, enabled }: { elements: PresenterOverlayElement[]; enabled: boolean } = $props();
	let shown = $derived(elements);
	export const show = (next: PresenterOverlayElement[]) => { shown = next; };
</script>

<PresenterOverlayCanvas elements={shown} {enabled} />
