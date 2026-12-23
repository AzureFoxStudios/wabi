<script lang="ts">
	import { _ } from '$lib/i18n';
	import { createEventDispatcher } from 'svelte';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';

	export let isOpen = false;
	export let overlayZIndex: number | string | null = null;

	const dispatch = createEventDispatcher();

	let imageFile: File | null = null;
	let previewUrl: string | null = null;
	let error = '';
	let fileInput: HTMLInputElement;

	// Reset state when modal opens/closes
	$: if (isOpen) {
		imageFile = null;
		previewUrl = null;
		error = '';
		if (fileInput) fileInput.value = ''; // Clear file input on modal open
	}

	function closeModal() {
		isOpen = false;
		imageFile = null;
		previewUrl = null;
		error = '';
		if (fileInput) fileInput.value = '';
	}

	function handleFileInput(event: Event) {
		const input = event.target as HTMLInputElement;
		const file = input.files?.[0];

		if (file) {
			if (!['image/jpeg', 'image/gif', 'image/png'].includes(file.type)) {
				error = $_('avatar_editor.bad_type');
				imageFile = null;
				previewUrl = null;
				return;
			}
			if (file.size > 5 * 1024 * 1024) {
				error = $_('avatar_editor.too_large');
				imageFile = null;
				previewUrl = null;
				return;
			}

			error = '';
			imageFile = file;
			const reader = new FileReader();
			reader.onload = (e) => {
				previewUrl = e.target?.result as string;
			};
			reader.readAsDataURL(file);
		} else {
			imageFile = null;
			previewUrl = null;
		}
	}

	function confirmSelection() {
		if (!imageFile || !previewUrl) {
			error = $_('avatar_editor.select_first');
			return;
		}

		// Dispatch the selected file and its data URL
		dispatch('change', { file: imageFile, dataUrl: previewUrl });
		closeModal();
	}
</script>

<BaseModal {isOpen} {overlayZIndex} onClose={closeModal} size="sm" padded title={$_('avatar_editor.title')} closeLabel={$_('common.close')}>
	<div class="pick">
		<button type="button" class="face" on:click={() => fileInput?.click()} aria-label={imageFile ? $_('avatar_editor.change_image') : $_('avatar_editor.choose_image')}>
			{#if previewUrl}<img src={previewUrl} alt={$_('avatar_editor.preview_alt')} />{:else}<Icon name="image" size={24} />{/if}
		</button>
		<div>
			<button type="button" class="w-btn" on:click={() => fileInput?.click()}>
				<Icon name="upload" />{imageFile ? $_('avatar_editor.change_image') : $_('avatar_editor.choose_image')}
			</button>
			<p>{$_('avatar_editor.instructions')}</p>
		</div>
		<input bind:this={fileInput} type="file" accept="image/jpeg,image/gif,image/png" on:change={handleFileInput} hidden />
	</div>
	{#if error}<Notice title={error} />{/if}
	<svelte:fragment slot="footer">
		<div class="w-dialog__foot">
			<button type="button" class="w-btn w-btn--quiet" on:click={closeModal}>{$_('common.cancel')}</button>
			<button type="button" class="w-btn w-btn--primary" on:click={confirmSelection} disabled={!previewUrl}>{$_('avatar_editor.use_image')}</button>
		</div>
	</svelte:fragment>
</BaseModal>

<style>
	.pick {
		display: flex;
		align-items: center;
		gap: 20px;
	}
	.pick p {
		margin: 8px 0 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.face {
		display: grid;
		flex: none;
		width: 112px;
		height: 112px;
		padding: 0;
		overflow: hidden;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--w-avr);
		background: var(--w-sink);
		color: var(--w-mute);
		cursor: pointer;
		place-items: center;
	}
	.face:hover {
		color: var(--w-text);
	}
	.face:focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: 2px;
	}
	.face img {
		width: 100%;
		height: 100%;
		object-fit: cover;
	}
</style>
