<!--
	Color field: a swatch that opens the system picker, and the hex value beside it to type or paste.
	Both name themselves from `label`; the row around it shows the words.

	<ColorField label="Accent" value={accent} onchange={(hex) => (accent = hex)} />
-->
<script lang="ts">
	import { _ } from '$lib/i18n';

	interface Props {
		label: string;
		/** `#rrggbb`. */
		value: string;
		disabled?: boolean;
		id?: string;
		/** Every step while picking or typing. */
		oninput?: (hex: string) => void;
		/** Once, when the choice is made. */
		onchange?: (hex: string) => void;
	}

	let { label, value, disabled = false, id, oninput, onchange }: Props = $props();

	let typed = $state<string | null>(null);

	/** `abc`, `#abc` and `#AABBCC` all count; anything else is not a color yet. */
	function read(text: string): string | null {
		const hex = text.trim().replace(/^#/, '').toLowerCase();
		if (/^[0-9a-f]{6}$/.test(hex)) return `#${hex}`;
		return /^[0-9a-f]{3}$/.test(hex) ? `#${[...hex].map((c) => c + c).join('')}` : null;
	}

	function type(text: string) {
		typed = text;
		const hex = text.replace(/^#/, '').length === 6 ? read(text) : null;
		if (hex) oninput?.(hex);
	}

	/** Leaving the field settles it: a readable value is kept, anything else goes back to the color shown. */
	function settle() {
		const hex = typed === null ? null : read(typed);
		typed = null;
		if (!hex) return;
		oninput?.(hex);
		onchange?.(hex);
	}
</script>

<span class="color-field" class:disabled>
	<input
		{id}
		class="color-field__swatch"
		type="color"
		aria-label={label}
		{value}
		{disabled}
		oninput={(event) => oninput?.(event.currentTarget.value)}
		onchange={(event) => onchange?.(event.currentTarget.value)}
	/>
	<input
		class="color-field__hex"
		type="text"
		aria-label={$_('color_field.hex', { values: { label } })}
		aria-invalid={typed !== null && typed.replace(/^#/, '').length >= 6 && !read(typed) ? 'true' : undefined}
		value={typed ?? value}
		maxlength="7"
		spellcheck="false"
		autocomplete="off"
		{disabled}
		oninput={(event) => type(event.currentTarget.value)}
		onblur={settle}
		onkeydown={(event) => { if (event.key === 'Enter') settle(); }}
	/>
</span>

<style>
	.color-field {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		box-sizing: border-box;
		height: 32px;
		padding: 0 8px 0 4px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-md);
		background: var(--w-sink);
	}
	.color-field:focus-within {
		border-color: var(--w-accent);
	}
	.color-field.disabled {
		opacity: 0.45;
	}
	.color-field__swatch {
		flex: none;
		width: 24px;
		height: 24px;
		margin: 0;
		padding: 0;
		border: 0;
		border-radius: var(--radius-sm);
		background: none;
		cursor: pointer;
		appearance: none;
		-webkit-appearance: none;
	}
	.color-field__swatch::-webkit-color-swatch-wrapper {
		padding: 0;
	}
	.color-field__swatch::-webkit-color-swatch {
		border: var(--w-bw) solid var(--w-line);
		border-radius: var(--radius-sm);
	}
	.color-field__swatch::-moz-color-swatch {
		border: var(--w-bw) solid var(--w-line);
		border-radius: var(--radius-sm);
	}
	/* Doubled so the settings page's rule for plain text inputs does not draw a box inside this one. */
	.color-field .color-field__hex.color-field__hex {
		min-height: 0;
		width: 8ch;
		margin: 0;
		padding: 0;
		border: 0;
		background: transparent;
		color: var(--w-text);
		font: var(--w-t-mono);
		outline: none;
	}
	.color-field .color-field__hex.color-field__hex[aria-invalid='true'] {
		color: var(--w-danger);
	}
	.color-field:has(.color-field__hex:focus-visible) {
		outline: 2px solid var(--w-accent);
		outline-offset: 2px;
	}
	/* A finger needs more room than a mouse. */
	@media (pointer: coarse) {
		.color-field {
			height: 44px;
		}
		.color-field__swatch {
			width: 36px;
			height: 36px;
		}
	}
</style>
