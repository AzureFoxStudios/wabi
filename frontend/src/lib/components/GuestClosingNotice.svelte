<script lang="ts">
	/** Shown to a guest while the server gives notice that it is closing to guests. */
	import { _ } from '$lib/i18n';
	import { activeServerUrl } from '$lib/serverUrl';
	import { currentUser, socket } from '$lib/socket';
	import { isGuestAccount } from '$lib/guestAccount';
	import { closingToGuests, readGuestClosing, type GuestClosing } from '$lib/guestClosing';
	import { guestPlace, keepPlaceOpen } from '$lib/guestPlace';
	import Notice from './ui/Notice.svelte';

	let closing = $state<GuestClosing | null>(null);
	let dismissedAt = $state<number | null>(null);
	const guest = $derived(isGuestAccount($currentUser));
	const scope = $derived(`${$activeServerUrl}|${$currentUser?.dbUserId ?? ''}`);
	const time = $derived(closing ? new Date(closing.signOutAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');

	// Another server or account never keeps this one's notice.
	$effect(() => {
		void scope;
		closing = null;
		dismissedAt = null;
	});
	$effect(() => {
		const connection = $socket;
		if (!connection || !guest) return;
		const told = (payload: unknown) => {
			closing = readGuestClosing(payload);
			const registration = closing?.registration;
			if (registration) guestPlace.update((place) => place && { ...place, joining: registration });
		};
		connection.on('guest-access-closing', told);
		return () => connection.off('guest-access-closing', told);
	});

	$effect(() => { closingToGuests.set(guest ? closing : null); });
	$effect(() => () => closingToGuests.set(null));
</script>

{#if guest && closing && dismissedAt !== closing.signOutAt}
	<div class="guest-closing">
		<Notice tone="warn" title={$_('guest_closing.title', { values: { time } })} text={$_(closing.nextStep)}>
			{#snippet actions()}
				{#if $guestPlace && closing?.registration !== 'closed'}
					<button type="button" class="w-btn w-btn--sm" onclick={() => keepPlaceOpen.set(true)}>{$_('guest_place.keep')}</button>
				{/if}
				<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={() => (dismissedAt = closing?.signOutAt ?? null)}>{$_('guest_closing.dismiss')}</button>
			{/snippet}
		</Notice>
	</div>
{/if}

<style>
	.guest-closing {
		position: fixed;
		z-index: 60;
		/* Under the masthead: two bars on a desktop, one on a phone. */
		top: calc(env(safe-area-inset-top, 0px) + 104px);
		left: 50%;
		width: min(520px, calc(100vw - 32px));
		transform: translateX(-50%);
		border-radius: var(--radius-lg);
		background: var(--w-raise);
		box-shadow: var(--w-shadow);
	}
	@media (max-width: 767px) {
		.guest-closing {
			top: calc(env(safe-area-inset-top, 0px) + 60px);
		}
		.guest-closing :global(.w-notice__actions) {
			grid-column: 2;
			grid-row: auto;
			margin-top: 8px;
		}
	}
</style>
