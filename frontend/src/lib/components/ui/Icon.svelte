<!--
	The one icon component (design contract §6): <Icon name="search" size={16} />.

	- Geometry comes from the registry in ./icons.ts; this component owns the presentation
	  (24 grid, no fill, currentColor stroke 1.75, round caps and joins).
	- Decorative by default (aria-hidden, not focusable): the control around it carries the
	  words or the aria-label. Pass `label` only when the glyph stands alone and means
	  something on its own; it then becomes role="img" with that name.
	- `size` sets the width/height attributes (px for a number, any CSS length for a string).
	  Kit rules such as `.w-btn > svg` size glyphs by context and win over the attributes.
	- Colour is inherited: --w-mute idle, --w-text on hover, --w-sig for location,
	  --w-accent for on, all set by the host control.
-->
<script module lang="ts">
	const drawings = new Map<string, readonly Node[]>();
	/** The shapes of one icon, to be copied. Reading them out of their text each time takes longer than all the rest of a message. */
	function shapesOf(name: IconName): readonly Node[] {
		let shapes = drawings.get(name);
		if (!shapes) {
			const sheet = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
			sheet.innerHTML = ICONS[name];
			drawings.set(name, shapes = [...sheet.childNodes]);
		}
		return shapes;
	}
</script>

<script lang="ts">
	import type { SVGAttributes } from 'svelte/elements';
	import { ICONS, ICON_STROKE, isIconName, type IconName } from './icons';

	interface Props extends Omit<SVGAttributes<SVGSVGElement>, 'name' | 'children' | 'stroke'> {
		name: IconName;
		size?: number | string;
		/** Stroke width; the contract uses 1.75 everywhere except the 12px checkbox check. */
		stroke?: number;
		/** Accessible name for a glyph that stands alone. Omit for decorative icons. */
		label?: string;
		class?: string;
	}

	let { name, size = 18, stroke = ICON_STROKE, label, class: className = '', ...rest }: Props = $props();

	const known = $derived(isIconName(name));
	const dimension = $derived(typeof size === 'number' ? String(size) : size);

	const draw = (drawing: SVGSVGElement) => {
		if (!known && import.meta.env?.DEV) console.warn(`[Icon] unknown icon name "${String(name)}"`);
		drawing.replaceChildren(...(known ? shapesOf(name) : []).map((shape) => shape.cloneNode(true)));
	};
</script>

<svg
	{...rest}
	class={className ? `w-icon ${className}` : 'w-icon'}
	width={dimension}
	height={dimension}
	viewBox="0 0 24 24"
	fill="none"
	stroke="currentColor"
	stroke-width={stroke}
	stroke-linecap="round"
	stroke-linejoin="round"
	focusable="false"
	data-icon={name}
	role={label ? 'img' : undefined}
	aria-label={label || undefined}
	aria-hidden={label ? undefined : 'true'}
	{@attach draw}
>{#if typeof document === 'undefined' && known}<!-- Only for a page written on the server. -->{@html ICONS[name]}{/if}</svg>

<style>
	.w-icon {
		flex: none;
	}
	/* Decorative glyphs never catch the pointer: the control around them owns hover and clicks. */
	.w-icon[aria-hidden='true'] {
		pointer-events: none;
	}
</style>
