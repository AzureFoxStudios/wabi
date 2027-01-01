<!-- The menu of whatever thing was asked last (thing.ts). Mounted once per window, by thing.ts. -->
<script lang="ts">
	import ContextMenu from '$lib/components/context-menu/ContextMenu.svelte';
	import { _ } from '$lib/i18n';
	import { closeThingMenu, openThing } from './openThing';
</script>

<ContextMenu
	open={$openThing !== null}
	items={$openThing?.items ?? []}
	x={$openThing?.x ?? 0}
	y={$openThing?.y ?? 0}
	anchor={$openThing?.anchor ?? null}
	align={$openThing?.align ?? 'start'}
	ariaLabel={$_('thing_menu.label')}
	over={$openThing?.over ?? null}
	headerLabel={$openThing?.title ?? null}
	returnFocus={$openThing?.from ?? null}
	onClose={closeThingMenu}
/>

<style>
	/* A long press opens the menu, and not the phone's own sheet for a link or its handles for words. */
	@media (pointer: coarse) {
		:global([data-thing]) { -webkit-touch-callout: none; -webkit-user-select: none; user-select: none; }
		:global([data-thing] .w-prose) { -webkit-touch-callout: default; -webkit-user-select: text; user-select: text; }
	}
</style>
