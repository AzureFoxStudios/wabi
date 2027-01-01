<!--
	Three dots that open the menu of a thing: the way there without a right mouse button.

	With `over` they lie on the end of the row and come with the pointer or the focus; whatever stands
	there and has `data-thing-tail` steps aside meanwhile. The row holds `use:thing` and these dots.

	On top of a thing that is open they always show (`openedThing`), with a `label` where it has one of its own.
-->
<script lang="ts">
	import { onDestroy } from 'svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { _ } from '$lib/i18n';
	import { closeMenuOf, closeThingMenu, openThing, showThingMenu, thingMenu, type Thing } from './openThing';
	import { host } from './thing';

	let { thing, over = false, always = over, label, size = 16, class: className = 'w-ibtn w-ibtn--sm' }: { thing: Thing; over?: boolean; /** There is always something in the menu: a long list need not look. */ always?: boolean; label?: string; size?: number; class?: string } = $props();
	host();
	let button = $state<HTMLButtonElement | null>(null);
	// Dots by themselves would open nothing where nothing can be done.
	const any = $derived(always || thingMenu(thing).length > 0);
	const open = $derived($openThing !== null && $openThing.from === button);

	// Its row can go while the menu is open; the button is unbound by then.
	let was: HTMLButtonElement | null = null;
	$effect(() => { if (button) was = button; });
	onDestroy(() => closeMenuOf(was));

	function press(event: MouseEvent) {
		event.stopPropagation();
		if (open) closeThingMenu();
		else if (button) showThingMenu(thing, { below: button, align: 'end' }, button);
	}
</script>

<!-- Over a row the arrow keys and Tab go from row to row; its menu is on the menu key there. -->
{#if any}
<button
	bind:this={button}
	type="button"
	class={['thing-dots', className, over && 'thing-dots--over', open && 'thing-dots--open']}
	tabindex={over ? -1 : undefined}
	aria-haspopup="menu"
	aria-expanded={open}
	aria-label={label ?? $_('thing_menu.more_for', { values: { name: thing.title } })}
	onclick={press}
	onkeydown={over ? (event) => event.stopPropagation() : undefined}
>
	<Icon name="more" {size} />
</button>
{/if}

<style>
	:global([data-thing]:has(> .thing-dots--over)) { position: relative; }
	.thing-dots--over { position: absolute; top: 50%; right: 6px; opacity: 0; transform: translateY(-50%); }
	:global([data-thing]:is(:hover, :focus-within)) > .thing-dots--over,
	.thing-dots--open { opacity: 1; }
	:global([data-thing]:has(> .thing-dots--over):is(:hover, :focus-within) [data-thing-tail]) { visibility: hidden; }
	/* A finger has the long press; dots nobody sees would only catch taps meant for the row. */
	@media (hover: none) {
		.thing-dots--over { display: none; }
		:global([data-thing]:has(> .thing-dots--over):is(:hover, :focus-within) [data-thing-tail]) { visibility: visible; }
	}
</style>
