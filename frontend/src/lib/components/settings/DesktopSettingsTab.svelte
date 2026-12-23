<script lang="ts">
	/** Settings › Desktop app: the window, zoom and updates of the installed app (desktopShell.ts). */
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { checkForUpdate, desktopAction, desktopShell, installUpdate, loadDesktopShell, MAX_ZOOM, MIN_ZOOM, reportDesktopError, setDevBuilds, setQuitOnClose, updateBusy } from '$lib/desktopShell';
	import { desktopServerRailPinned } from '$lib/serverNavigationPreference';
	import Icon from '../ui/Icon.svelte';
	import Switch from '../ui/Switch.svelte';

	const shell = $derived($desktopShell);
	/** Until the app has answered: that it is being asked, or nothing when it could not say (the notice does). */
	const unknown = $derived(shell.error ? '' : $_('common.loading'));
	const update = $derived(shell.update);
	const updateLine = $derived(
		update.kind === 'checking' ? $_('titlebar.checking')
			: update.kind === 'available' ? $_('titlebar.version_available', { values: { version: update.version } })
				: update.kind === 'current' ? $_('titlebar.up_to_date')
					: update.kind === 'downloading' ? $_('titlebar.downloading', { values: { version: update.version } })
						: update.kind === 'failed' ? update.reason
							: $_('settings.desktop.version', { values: { version: shell.version || '…' } })
	);

	onMount(() => {
		if (!shell.ready) loadDesktopShell().catch(reportDesktopError);
	});
</script>

{#if shell.error}
	<div class="w-notice" role="alert">
		<Icon name="alert" />
		<p class="w-notice__text">{shell.error}</p>
	</div>
{/if}

<section class="settings-block" aria-labelledby="desktop-window-title">
	<h3 class="settings-block__title" id="desktop-window-title">{$_('settings.desktop.window')}</h3>
	<div class="w-srows">
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="desktop-quit">{$_('titlebar.quit_when_closed')}</p>
				<p class="w-srow__hint" id="desktop-quit-hint">{!shell.ready ? unknown : shell.quitOnClose ? $_('settings.desktop.quit_hint') : $_('settings.desktop.keep_hint')}</p>
			</div>
			<div class="w-srow__control">
				{#if shell.ready}<Switch labelledby="desktop-quit" describedby="desktop-quit-hint" checked={shell.quitOnClose} controlled onchange={(on) => void setQuitOnClose(on)} />{/if}
			</div>
		</div>
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="desktop-rail">{$_('titlebar.pin_rail')}</p>
				<p class="w-srow__hint">{$_('rb.rail_desc')}</p>
			</div>
			<div class="w-srow__control">
				<Switch labelledby="desktop-rail" checked={$desktopServerRailPinned} onchange={(on) => desktopServerRailPinned.set(on)} />
			</div>
		</div>
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="desktop-zoom">{$_('settings.desktop.zoom')}</p>
				<p class="w-srow__hint">{$_('settings.desktop.zoom_hint')}</p>
			</div>
			<div class="w-srow__control desktop-zoom" role="group" aria-labelledby="desktop-zoom">
				<button type="button" class="w-ibtn" aria-label={$_('settings.desktop.zoom_out')} disabled={!shell.ready || shell.zoom <= MIN_ZOOM} onclick={() => void desktopAction('zoom-out')}><Icon name="minus" /></button>
				<button type="button" class="w-btn w-btn--quiet w-btn--sm desktop-zoom__value" title={$_('settings.desktop.zoom_reset')} disabled={!shell.ready} onclick={() => void desktopAction('zoom-reset')}>{shell.ready ? `${Math.round(shell.zoom * 100)}%` : '–'}</button>
				<button type="button" class="w-ibtn" aria-label={$_('settings.desktop.zoom_in')} disabled={!shell.ready || shell.zoom >= MAX_ZOOM} onclick={() => void desktopAction('zoom-in')}><Icon name="plus" /></button>
			</div>
		</div>
	</div>
</section>

<section class="settings-block" aria-labelledby="desktop-updates-title">
	<h3 class="settings-block__title" id="desktop-updates-title">{$_('settings.desktop.updates')}</h3>
	<div class="w-srows">
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label">{$_('titlebar.check_updates')}</p>
				<p class="w-srow__hint" class:is-error={update.kind === 'failed'} role="status">{updateLine}</p>
			</div>
			<div class="w-srow__control">
				{#if 'version' in update && update.version}
					<button type="button" class="w-btn w-btn--primary w-btn--sm" disabled={updateBusy(update)} onclick={() => void installUpdate()}>{$_('titlebar.install_version', { values: { version: update.version } })}</button>
				{:else}
					<button type="button" class="w-btn w-btn--sm" disabled={updateBusy(update)} onclick={() => void checkForUpdate()}>{$_('settings.desktop.check')}</button>
				{/if}
			</div>
		</div>
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="desktop-dev">{$_('titlebar.dev_builds')}</p>
				<p class="w-srow__hint" id="desktop-dev-hint">{$_('settings.desktop.dev_hint')}</p>
			</div>
			<div class="w-srow__control">
				{#if shell.ready}<Switch labelledby="desktop-dev" describedby="desktop-dev-hint" checked={shell.devBuilds} controlled disabled={updateBusy(update)} onchange={(on) => void setDevBuilds(on)} />{/if}
			</div>
		</div>
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label">{$_('titlebar.open_logs')}</p>
				<p class="w-srow__hint">{$_('settings.desktop.logs_hint')}</p>
			</div>
			<div class="w-srow__control">
				<button type="button" class="w-btn w-btn--sm" onclick={() => void desktopAction('logs')}>{$_('settings.desktop.open')}</button>
			</div>
		</div>
	</div>
</section>

<style>
	.desktop-zoom {
		display: flex;
		align-items: center;
		gap: 4px;
	}
	.desktop-zoom__value {
		min-width: 60px;
		font: var(--w-t-mono);
	}
	.is-error {
		color: var(--w-danger);
	}
</style>
