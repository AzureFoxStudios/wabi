<script lang="ts">
	/** One quiet line for a guest: what they are, until when their place waits, and the way to keep it. */
	import type { Component } from 'svelte';
	import { _, currentLocale } from '$lib/i18n';
	import { isGuestAccount } from '$lib/guestAccount';
	import { closingToGuests } from '$lib/guestClosing';
	import { guestPlace, keepPlaceOpen, waitsUntil } from '$lib/guestPlace';
	import { currentUser } from '$lib/socket';
	import { showToast } from '$lib/toast';

	const place = $derived(isGuestAccount($currentUser) ? $guestPlace : null);
	let now = $state(Date.now());
	$effect(() => {
		if (!place) return;
		now = Date.now();
		const clock = setInterval(() => { now = Date.now(); }, 30_000);
		return () => clearInterval(clock);
	});
	const time = $derived(place ? waitsUntil(place, now, $currentLocale ?? undefined) : '');

	let Window = $state.raw<Component<{ name: string; onclose: () => void }> | null>(null);
	/** The name stands still: after it is kept, the person is no guest any more while the window still says so. */
	let name = $state('');
	$effect(() => {
		if (!$keepPlaceOpen || Window) return;
		name = $currentUser?.username ?? '';
		void import('./KeepPlace.svelte').then(
			(loaded) => { Window = loaded.default; },
			() => { keepPlaceOpen.set(false); showToast($_('guest_place.not_loaded'), 'error'); }
		);
	});
	function close(): void {
		keepPlaceOpen.set(false);
		Window = null;
	}
</script>

{#if place && !$closingToGuests}
	<div class="guest-place" role="note">
		<p>{$_('guest_place.line', { values: { time } })}{#if place.joining === 'closed'}{' '}{$_('guest_place.line_closed')}{/if}</p>
		{#if place.joining !== 'closed'}<button type="button" class="w-btn w-btn--sm" onclick={() => keepPlaceOpen.set(true)}>{$_('guest_place.keep')}</button>{/if}
	</div>
{/if}
{#if Window && $keepPlaceOpen}<Window {name} onclose={close} />{/if}

<style>
	.guest-place {
		display: flex;
		flex: none;
		align-items: center;
		justify-content: space-between;
		gap: 6px 12px;
		padding: 6px 16px;
		border-bottom: var(--w-bw) solid var(--w-line);
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.guest-place p { min-width: 0; margin: 0; text-wrap: pretty; }
	.guest-place button { flex: none; }
</style>
