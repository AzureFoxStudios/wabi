<script lang="ts">
	import { _ } from '$lib/i18n';
	import BaseModal from './BaseModal.svelte';

	let {
		open = false,
		channelName = '',
		memberCount = 0,
		onCreate,
		onClose
	}: {
		open?: boolean;
		channelName?: string;
		memberCount?: number;
		onCreate: (roomCount: number, autoAssign: boolean) => void;
		onClose: () => void;
	} = $props();

	let suggestedCount = $derived(Math.max(2, Math.ceil(Math.max(memberCount, 2) / 2)));
	let roomCount = $state(0);
	let autoAssign = $state(true);

	// Re-seed the input each time the modal opens.
	$effect(() => {
		if (open) {
			roomCount = suggestedCount;
			autoAssign = true;
		}
	});

	let isValid = $derived(
		Number.isInteger(roomCount) && roomCount >= 2 && roomCount <= 20
	);

	function submit() {
		if (!isValid) return;
		onCreate(roomCount, autoAssign);
	}
</script>

<BaseModal
	isOpen={open}
	{onClose}
	size="sm"
	padded
	title={$_('brm.title')}
	note={channelName ? $_('brm.split_named', { values: { channel: channelName } }) : $_('brm.split_this')}
>
	<form id="breakout-rooms" onsubmit={(event) => { event.preventDefault(); submit(); }}>
		<label>
			<span class="w-label">{$_('brm.rooms_label')}</span>
			<input class="w-field" type="number" min="2" max="20" step="1" bind:value={roomCount} />
			{#if memberCount > 0}<small>{memberCount === 1 ? $_('brm.in_channel_one', { values: { count: memberCount } }) : $_('brm.in_channel_other', { values: { count: memberCount } })}</small>{/if}
		</label>
		<label class="spread"><input class="w-check" type="checkbox" bind:checked={autoAssign} />{$_('brm.auto')}</label>
	</form>
	<div slot="footer" class="w-dialog__foot">
		<button type="button" class="w-btn w-btn--quiet" onclick={onClose}>{$_('common.cancel')}</button>
		<button type="submit" form="breakout-rooms" class="w-btn w-btn--primary" disabled={!isValid}>{$_('brm.create')}</button>
	</div>
</BaseModal>

<style>
	form {
		display: grid;
		gap: 16px;
	}
	label {
		display: grid;
		gap: 6px;
	}
	small {
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
	.spread {
		grid-template-columns: auto 1fr;
		align-items: center;
		gap: 10px;
		font: var(--w-t-small);
	}
</style>
