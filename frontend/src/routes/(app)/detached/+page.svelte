<!--
	One panel in a window of its own (desktop window or pop-up). The system draws the window's frame;
	PanelWindowFrame adds the dock's header, with the way back beside the page. Usually the main window draws
	that in a window of its own making (windowing/panelPage.ts); this page is for where it can't. Its session is borrowed from the
	main window: hooks.client.ts starts that before anything here runs (detachedSession.ts).
-->
<script lang="ts">
	import { onDestroy, onMount, tick } from 'svelte';
	import { browser } from '$app/environment';
	import { page } from '$app/state';
	import { _ } from '$lib/i18n';
	import { tryRefresh } from '$lib/api/authRefresh';
	import { adoptIdentityFromToken, getAuthToken, getStoredDbUserId, getStoredUsername } from '$lib/authSession';
	import { confirmAction } from '$lib/confirm';
	import PanelWindowFrame from '$lib/components/windowing/PanelWindowFrame.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import { readDetachedPanel } from '$lib/detachedPanels';
	import { detachedEnded, draftsKept, holdDrafts, returnToMain } from '$lib/detachedSession';
	// Hears a sign-out in another window, also while no panel here needs notes.
	import '$lib/notes/scope';
	import { sayRefusals } from '$lib/meetings/actions';
	import { currentUser, disconnect, initSocket } from '$lib/socket';
	import { initializeTheme, syncThemeToLocalStorage, watchThemeChanges } from '$lib/theme/initTheme';
	import { startTimedThemeModeScheduler } from '$lib/timedThemeMode';
	import { isDesktopTauri } from '$lib/tauri-platform';
	import { leaveDraftsToOtherWindow } from '$lib/draftShelf';
	import { draftsToMove, hasUnsent } from '$lib/windowing/windowDrafts';
	import { neverAPhone } from '$lib/windowing/ownWindow';
	import { askBeforeClosing, closeSelf } from '$lib/windowing/windowLink';
	import { canAccessWorkspacePanel } from '$lib/workspacePanels';

	if (browser) onDestroy(neverAPhone());

	const asked = readDetachedPanel(page.url);
	const panel = asked?.panel ?? null;
	let ready = $state(false);
	const problem = $derived(
		!panel ? $_('detached.invalid_request')
			: $detachedEnded ? $_(`detached.${$detachedEnded}`)
				: ready && !canAccessWorkspacePanel(panel, $currentUser) ? $_('detached.no_permission') : null
	);

	// Stopped is stopped: nothing here stays connected to a session that is over.
	$effect(() => {
		if ($detachedEnded) disconnect();
	});

	/** What the main window got last. */
	let moved: ReturnType<typeof draftsToMove> = null;
	onMount(() => {
		const stopAsking = askBeforeClosing(hasUnsent, () => confirmAction({
			title: $_('detached.close_title'), body: $_('detached.close_text'), confirm: $_('detached.close'), cancel: $_('common.cancel'), danger: true
		}));
		const stopHolding = holdDrafts({
			typed: () => (moved = draftsToMove(isDesktopTauri())),
			close: async () => {
				// Taken down first: an editor in it may ask about its own words, which the main window has.
				ready = false;
				await tick();
				await stopAsking();
				// The main window has the forum's words now, and keeps them itself.
				leaveDraftsToOtherWindow('forum', moved?.drafts.filter(({ kind }) => kind === 'forum') ?? []);
				await closeSelf();
			}
		});
		return () => {
			stopHolding();
			void stopAsking();
		};
	});

	// The main window tells the news; what was pressed in this one is answered here.
	onMount(() => sayRefusals(false));

	onMount(() => {
		if (!panel) return;
		const stops: Array<() => void> = [];
		let gone = false;
		void (async () => {
			// The main window may have been slow to answer at boot. Never connect as nobody.
			if (getStoredUsername() && !getAuthToken() && !$detachedEnded) await tryRefresh();
			// Every tab shares the stored name; this window's is the one its token belongs to.
			adoptIdentityFromToken();
			const username = getStoredUsername();
			const token = getAuthToken();
			if (gone || $detachedEnded) return;
			if (!username || !token) {
				detachedEnded.set('signed_out');
				return;
			}
			initSocket(username, token);
			const registered = Boolean(getStoredDbUserId());
			await initializeTheme(registered);
			if (gone) return;
			stops.push(watchThemeChanges(), startTimedThemeModeScheduler());
			if (!registered) stops.push(syncThemeToLocalStorage());
			ready = true;
		})().catch((error) => {
			console.error('[detached] Could not start:', error);
			if (!$detachedEnded) detachedEnded.set('unreachable');
		});
		return () => {
			gone = true;
			stops.forEach((stop) => stop());
			disconnect();
		};
	});
</script>

{#if problem}
	<main class="detached-stop">
		<div class="detached__stop" role="alert">
			<h1>{$_('detached.stopped_title')}</h1>
			<p>{problem}</p>
			<div class="detached__acts">
				{#if $detachedEnded === 'unreachable'}
					<button type="button" class="w-btn w-btn--primary" onclick={() => location.reload()}>{$_('detached.try_again')}</button>
				{/if}
				<button type="button" class="w-btn" onclick={() => void closeSelf()}>{$_('detached.close')}</button>
			</div>
		</div>
	</main>
{:else if panel && browser}
	<PanelWindowFrame {panel} page={document} {ready} ondock={returnToMain}>
		{#snippet notice()}
			{#if $draftsKept}<Notice tone="warn" title={$_(`detached.kept_${$draftsKept}`)} />{/if}
		{/snippet}
	</PanelWindowFrame>
{/if}

<style>
	.detached-stop {
		display: flex;
		height: 100dvh;
		background: var(--w-bg2);
		color: var(--w-text);
		font-family: var(--w-sans);
	}
	.detached__stop {
		margin: auto;
		max-width: 40ch;
		padding: 24px;
	}
	.detached__stop h1 {
		margin: 0 0 8px;
		font: var(--w-t-heading);
	}
	.detached__stop p {
		margin: 0;
		color: var(--w-mute);
		font: var(--w-t-ui);
	}
	.detached__acts {
		display: flex;
		gap: 8px;
		margin-top: 20px;
	}
	:global(body) {
		margin: 0;
		overflow: hidden;
	}
</style>
