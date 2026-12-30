<!-- One password, typed once: the eye shows it instead of a second field. -->
<script lang="ts">
	import type { HTMLInputAttributes } from 'svelte/elements';
	import { _ } from '$lib/i18n';
	import Icon from './Icon.svelte';

	let { value = $bindable(''), invalid = false, ...rest }: { value?: string; invalid?: boolean } & Omit<HTMLInputAttributes, 'type' | 'value' | 'class'> = $props();
	let shown = $state(false);
</script>

<span class="w-field password-field">
	<input {...rest} type={shown ? 'text' : 'password'} bind:value aria-invalid={invalid || undefined} autocapitalize="none" spellcheck="false" />
	<button type="button" class="w-ibtn w-ibtn--sm" disabled={rest.disabled} onclick={() => (shown = !shown)} aria-label={shown ? $_('login.auth.hide_password') : $_('login.auth.show_password')} aria-pressed={shown}>
		<Icon name={shown ? 'eyeOff' : 'eye'} size={16} />
	</button>
</span>

<style>
	.password-field {
		padding-inline-end: 3px;
	}
	/* The eye is the field's whole right end under a finger: 44 by 44. */
	@media (pointer: coarse) {
		.password-field {
			padding-inline-end: 0;
		}
		.password-field > button {
			align-self: stretch;
			width: 44px;
			height: auto;
			margin: calc(-1 * var(--w-bw));
			margin-inline-start: 0;
		}
	}
</style>
