<script lang="ts">
	/** One line for the owner of a place, at most one at a time: what it is about and when is in ownerReminder.ts. */
	import type { Component } from 'svelte';
	import { _, currentLocale } from '$lib/i18n';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { getAuthToken } from '$lib/authSession';
	import { canUseDesktopHosting, hostCommand, type HostStatus } from '$lib/desktopHosting';
	import { setupWaits } from '$lib/adminNavigationState';
	import { askForCodesLater, codesAreDue, ownPlaceShut, type OwnPlace } from '$lib/ownerReminder';
	import { loadFirstSteps } from '$lib/firstSteps/load';
	import { forgetPlan, keptPlan, type Plan } from '$lib/firstSteps/plan';
	import { portal } from '$lib/actions/portal';
	import { communityRulesOpen, communityRulesWait } from '$lib/communityRulesUi';
	import { finishOwnerSetup } from '$lib/api/ownerSetup';
	import { countRecoveryCodes } from '$lib/recoveryCodes';
	import { activeServerUrl } from '$lib/serverUrl';
	import { currentUser } from '$lib/socket';
	import { connected } from '$lib/socketConnectionState';
	import { showToast } from '$lib/toast';
	import BaseModal from './BaseModal.svelte';
	import Notice from './ui/Notice.svelte';

	const NOT_NOW = 'wabi.ownPlace.notNow';
	const owner = $derived($currentUser?.highestRole === 'owner' ? ($currentUser.dbUserId ?? null) : null);

	let place = $state.raw<{ state: OwnPlace; name: string } | null>(null);
	let codes = $state(false);
	/** The panel with the codes, while its window is open. */
	let Panel = $state.raw<Component<{ heading?: boolean; ondirtychange?: (dirty: boolean) => void }> | null>(null);
	let unsaved = $state(false);
	let made = false;

	$effect(() => {
		const server = $activeServerUrl;
		place = null;
		void (async () => {
			if (sessionStorage.getItem(NOT_NOW) || !(await canUseDesktopHosting())) return;
			const host = await hostCommand<HostStatus>('host_status');
			const state = ownPlaceShut(localStorage, host, server, !!host.localUrl && !!getAuthToken(host.localUrl));
			if (state && server === $activeServerUrl) place = { state, name: host.communityName || $_('host_page.community_on_computer') };
		})().catch(() => { /* the app can't say how it stands: then nothing is said */ });
	});

	$effect(() => {
		const server = $activeServerUrl, account = owner;
		codes = false;
		made = false;
		if (!account || !$connected || !codesAreDue(localStorage, server, account)) return;
		void (async () => {
			await ensureFreshAccessToken(server).catch(() => undefined);
			const left = await countRecoveryCodes({ server, token: getAuthToken(server) ?? '' });
			if (server === $activeServerUrl && account === owner) codes = left.view === 'ready' && left.unused === 0;
		})();
	});

	/** The server was being built when its page went away, or nobody saw the end of it: the owner is back, and picks how it goes on. */
	let unbuilt = $state.raw<{ server: string; plan: Plan; Steps: Awaited<ReturnType<typeof loadFirstSteps>> } | null>(null);
	$effect(() => {
		const server = $activeServerUrl, handle = $currentUser?.handle;
		if (unbuilt && unbuilt.server !== server) unbuilt = null;
		if (!owner || !$connected || $setupWaits !== server || unbuilt) return;
		const kept = keptPlan(localStorage, server);
		// Somebody else's answers on a device they share are no plan for this owner.
		if (!kept || (handle && kept.answers.handle !== handle)) return askElsewhere(server);
		// Whoever is signed in has the account.
		const plan: Plan = { ...kept, done: [...new Set([...kept.done, 'account' as const])] };
		if (plan.seen) { void finishOwnerSetup(server).then((noted) => { if (noted) { forgetPlan(localStorage, server); setupWaits.set(null); } }); return; }
		void loadFirstSteps($currentLocale).then((Steps) => { if (server === $activeServerUrl && owner) unbuilt = { server, plan, Steps }; }, () => showToast($_('owner_reminder.not_loaded'), 'error'));
	});
	/** It was begun on another device, which has the answers. Here they can only finish what the server knows of. */
	const NOT_HERE = 'wabi.setupElsewhere.notNow:';
	let elsewhere = $state.raw<{ server: string; how: 'half' | 'none' } | null>(null);
	let finishing = $state(false);
	const builder = () => import('$lib/firstSteps/build');
	function askElsewhere(server: string): void {
		if (sessionStorage.getItem(NOT_HERE + server)) return;
		void builder().then((build) => build.stoppedElsewhere(server)).then((how) => { if (how && server === $activeServerUrl && owner) elsewhere = { server, how }; }, () => { /* asked again at the next visit */ });
	}
	$effect(() => { if (elsewhere && elsewhere.server !== $activeServerUrl) elsewhere = null; });
	async function finishElsewhere(goOn: boolean): Promise<void> {
		if (!elsewhere || finishing) return;
		const { server, how } = elsewhere;
		finishing = true;
		try {
			if (goOn) await (await builder()).finishHere(server, how, $_('owner_reminder.first_channel'));
			elsewhere = null;
			try { sessionStorage.setItem(NOT_HERE + server, '1'); } catch { /* it is said again after the next loading */ }
			if (await finishOwnerSetup(server) && $setupWaits === server) setupWaits.set(null);
		} catch { showToast($_('owner_reminder.stopped_failed'), 'error'); }
		finally { finishing = false; }
	}
	$effect(() => {
		communityRulesWait.set(unbuilt !== null);
		return () => communityRulesWait.set(false);
	});
	function built(): void {
		unbuilt = null;
		setupWaits.set(null);
		// Written by themselves a moment ago, so nobody has to read them out to them.
		communityRulesOpen.set(false);
	}

	function notNow(): void {
		place = null;
		try { sessionStorage.setItem(NOT_NOW, '1'); } catch { /* it is said again after the next loading */ }
	}
	function later(): void {
		codes = false;
		if (owner) askForCodesLater(localStorage, $activeServerUrl, owner);
	}
	async function openCodes(): Promise<void> {
		try { Panel = (await import('./admin/RecoveryCodesPanel.svelte')).default; }
		catch { showToast($_('owner_reminder.not_loaded'), 'error'); }
	}
	/** Codes on the screen are never shown again, so only their own button puts them away. Closed without any, the line stays. */
	function closeCodes(): void {
		if (unsaved) return;
		Panel = null;
		if (made) codes = false;
	}
</script>

{#if place || codes || elsewhere}
	<div class="owner-reminder">
		{#if elsewhere}
			<Notice tone="info" icon="server" title={$_('owner_reminder.stopped_title')} text={$_(`owner_reminder.stopped_${elsewhere.how}`)}>
				{#snippet actions()}
					<button type="button" class="w-btn w-btn--sm" disabled={finishing} aria-busy={finishing} onclick={() => void finishElsewhere(true)}>{$_('owner_reminder.go_on')}</button>
					<button type="button" class="w-btn w-btn--quiet w-btn--sm" disabled={finishing} onclick={() => void finishElsewhere(false)}>{$_('owner_reminder.leave')}</button>
				{/snippet}
			</Notice>
		{:else if place}
			<Notice tone="info" icon="server" title={$_(`owner_reminder.${place.state}_title`, { values: { name: place.name } })} text={$_(`owner_reminder.${place.state}_text`)}>
				{#snippet actions()}
					<a class="w-btn w-btn--sm" href="/host#invite">{$_('host_page.let_in_again')}</a>
					<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={notNow}>{$_('owner_reminder.not_now')}</button>
				{/snippet}
			</Notice>
		{:else}
			<Notice tone="info" icon="key" title={$_('owner_reminder.codes_title')} text={$_('owner_reminder.codes_text')}>
				{#snippet actions()}
					<button type="button" class="w-btn w-btn--sm" onclick={() => void openCodes()}>{$_('recovery_codes.make')}</button>
					<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={later}>{$_('owner_reminder.later')}</button>
				{/snippet}
			</Notice>
		{/if}
	</div>
{/if}
{#if unbuilt}<div class="unbuilt" use:portal><unbuilt.Steps server={unbuilt.server} resume={unbuilt.plan} ondone={built} onsignin={() => location.reload()} /></div>{/if}
<BaseModal isOpen={Panel !== null} onClose={closeCodes} title={$_('recovery_codes.title')} size="md" padded showCloseButton={!unsaved} closeLabel={$_('common.close')}>
	{#if Panel}<Panel heading={false} ondirtychange={(dirty) => { unsaved = dirty; if (dirty) made = true; }} />{/if}
</BaseModal>

<style>
	/* Over every window: what the app shows a newcomer waits behind it. */
	.unbuilt { position: fixed; z-index: calc(var(--z-modal, 1500) + 10); inset: 0; }
	.owner-reminder {
		/* Over the stage it stands in: it covers neither the channel list nor the panel beside the room. */
		position: absolute;
		/* Under GuestClosingNotice.svelte (60), which has a time to keep. */
		z-index: 59;
		/* Under the masthead: two bars on a desktop, one on a phone. */
		top: calc(env(safe-area-inset-top, 0px) + 104px);
		left: 50%;
		width: min(520px, calc(100% - 32px));
		transform: translateX(-50%);
		border-radius: var(--radius-lg);
		background: var(--w-raise);
		box-shadow: var(--w-shadow);
	}
	.owner-reminder :global(.w-notice__actions) {
		grid-column: 2;
		grid-row: auto;
		margin-top: 8px;
	}
	@media (max-width: 767px) {
		.owner-reminder {
			top: calc(env(safe-area-inset-top, 0px) + 72px);
		}
	}
</style>
