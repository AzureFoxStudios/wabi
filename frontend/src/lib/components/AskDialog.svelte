<!-- The dialog behind $lib/ask: one field, or one list to pick from. Use the service, not this. -->
<script lang="ts">
	import type { AskDialogProps } from '$lib/ask';
	import BaseModal from './BaseModal.svelte';

	let { title, body, text, choices, cancel, onanswer }: AskDialogProps = $props();
	const field = $props.id();
	let value = $state((() => text?.value ?? '')());
	const ready = $derived(!!text && (text.allowEmpty || !!value.trim()));

	/** The dialog's frame takes the focus in a microtask queued after this one, so wait one more. */
	function select(node: HTMLInputElement | HTMLTextAreaElement) {
		queueMicrotask(() => queueMicrotask(() => { node.focus({ preventScroll: true }); node.select(); }));
	}
	function submit(event: SubmitEvent) {
		event.preventDefault();
		if (ready) onanswer(value);
	}
</script>

<BaseModal isOpen {title} size="sm" padded onClose={() => onanswer(null)} overlayZIndex="calc(var(--z-lightbox, 12000) + 10)">
	<div class="ask">
		{#if body}<p>{body}</p>{/if}
		{#if text}
			<form id={field} onsubmit={submit}>
				<label class:sr-only={!text.label} for={`${field}-value`}>{text.label ?? title}</label>
				{#if text.multiline}
					<textarea id={`${field}-value`} class="w-field" rows="7" bind:value placeholder={text.placeholder} maxlength={text.maxLength} readonly={text.readonly} spellcheck="false" use:select></textarea>
				{:else}
					<input id={`${field}-value`} class="w-field" type="text" bind:value placeholder={text.placeholder} maxlength={text.maxLength} readonly={text.readonly} autocomplete="off" use:select />
				{/if}
			</form>
		{:else if choices}
			<ul>
				{#each choices as choice (choice.value)}
					<li><button type="button" onclick={() => onanswer(choice.value)}><span>{choice.label}</span>{#if choice.detail}<small>{choice.detail}</small>{/if}</button></li>
				{/each}
			</ul>
		{/if}
	</div>
	<footer class="w-dialog__foot" slot="footer">
		{#if !text?.readonly}<button type="button" class="w-btn w-btn--quiet" onclick={() => onanswer(null)}>{cancel}</button>{/if}
		{#if text}<button type="submit" form={field} class="w-btn w-btn--primary" disabled={!ready}>{text.confirm}</button>{/if}
	</footer>
</BaseModal>

<style>
	.ask { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; padding-bottom: 20px; }
	p { margin: 0; overflow-wrap: anywhere; color: var(--w-mute); font: var(--w-t-ui); text-wrap: pretty; }
	form { display: grid; gap: 6px; }
	label { font: var(--w-t-label); }
	textarea { font: var(--w-t-mono); }
	ul { max-height: min(420px, 50dvh); margin: 0; padding: 0; overflow-y: auto; border-block: var(--w-bw) solid var(--w-line); list-style: none; }
	li + li { border-top: var(--w-bw) solid var(--w-line); }
	li button { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; width: 100%; min-height: 40px; margin: 0; padding: 9px 10px; border: 0; background: none; color: var(--w-text); font: var(--w-t-ui); text-align: start; cursor: pointer; }
	li button:hover { background: var(--w-raise); }
	li button:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	li span { min-width: 0; overflow-wrap: anywhere; }
	small { flex: none; color: var(--w-faint); font: var(--w-t-mono); }
</style>
