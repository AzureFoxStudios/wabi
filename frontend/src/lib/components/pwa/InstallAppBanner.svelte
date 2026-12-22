<script lang="ts">
	import { _ } from '$lib/i18n';
	import { canInstallPwa, dismissInstallBanner, isInstallBannerDismissed, promptInstall } from '$lib/pwa/installPrompt';
	import { isStandaloneDisplay } from '$lib/pwa/platform';
	import { isMobile } from '$lib/layoutStoreStates';

	let busy = false;
	let hidden = isInstallBannerDismissed() || isStandaloneDisplay();

	$: show = !hidden && $canInstallPwa && $isMobile;

	async function onInstall() {
		busy = true;
		try {
			const outcome = await promptInstall();
			if (outcome === 'accepted' || outcome === 'dismissed') hidden = true;
		} finally {
			busy = false;
		}
	}

	function onDismiss() {
		dismissInstallBanner();
		hidden = true;
	}
</script>

{#if show}
	<div class="install" role="region" aria-label={$_('iab.aria')}>
		<div class="text">
			<strong>{$_('iab.title')}</strong>
			<span>{$_('iab.desc')}</span>
		</div>
		<div class="acts">
			<button type="button" class="w-btn w-btn--quiet" on:click={onDismiss}>{$_('iab.not_now')}</button>
			<button type="button" class="w-btn w-btn--primary" disabled={busy} aria-busy={busy} on:click={onInstall}>{$_('iab.install')}</button>
		</div>
	</div>
{/if}

<style>
	.install {
		position: fixed;
		right: 12px;
		bottom: calc(var(--mobile-nav-height, 56px) + 12px + env(safe-area-inset-bottom, 0px));
		left: 12px;
		z-index: calc(var(--z-toast, 2000) - 1);
		display: grid;
		gap: 12px;
		padding: 16px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-lg);
		background: var(--w-bg2);
		box-shadow: var(--w-shadow);
	}
	.text {
		display: grid;
		gap: 2px;
		color: var(--w-text);
		font: var(--w-t-label);
	}
	.text span {
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.acts {
		display: flex;
		gap: 8px;
	}
	.acts .w-btn {
		flex: 1;
		min-height: 44px;
	}
</style>
