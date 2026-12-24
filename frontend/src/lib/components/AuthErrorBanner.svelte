<script lang="ts">
	import { _ } from '$lib/i18n';
	import { authStore } from '$lib/authStore';
	import Notice from '$lib/components/ui/Notice.svelte';

	const SHOWN_MS = 8000;
	const error = $derived($authStore.isAuthError ? $authStore.error : null);
	const title = $derived(
		error?.type === 'session_expired' || error?.type === 'invalid_token'
			? $_('auth_banner.session')
			: error?.type === 'guest_ended'
				? $_('auth_banner.guest')
				: error?.type === 'connection_lost'
					? $_('auth_banner.connection')
					: $_('auth_banner.other')
	);

	// One timer per message, so an older one can't close a newer message early.
	$effect(() => {
		if (!error) return;
		const timer = setTimeout(() => authStore.clearAuthError(), SHOWN_MS);
		return () => clearTimeout(timer);
	});
</script>

{#if error}
	<div class="auth-banner">
		<Notice {title} text={error.type === 'connection_lost' ? $_('connection_badge.keeps_trying') : error.message} tone={error.type === 'auth_failed' ? 'danger' : 'warn'} ondismiss={() => authStore.clearAuthError()} dismissLabel={$_('common.close')} />
	</div>
{/if}

<style>
	.auth-banner {
		position: fixed;
		top: calc(12px + env(safe-area-inset-top, 0px));
		left: 50%;
		z-index: var(--z-lightbox, 2000);
		width: min(480px, calc(100vw - 24px));
		translate: -50% 0;
		border-radius: var(--radius-md);
		background: var(--w-bg2);
		box-shadow: var(--w-shadow);
	}
</style>
