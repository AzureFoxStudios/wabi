<!--
	For the owner of a new server whose set-up isn't over. With the plan on this device, the pages stand over the
	app until somebody went in. Without it, a line offers what the server itself knows of. OwnerReminder.svelte
	loads this only when the server says that the set-up still waits.
-->
<script lang="ts">
	import { _, currentLocale } from '$lib/i18n';
	import { setupWaits } from '$lib/adminNavigationState';
	import { portal } from '$lib/actions/portal';
	import { finishOwnerSetup } from '$lib/api/ownerSetup';
	import { communityRulesOpen, communityRulesWait } from '$lib/communityRulesUi';
	import { currentUser } from '$lib/socket';
	import { connected } from '$lib/socketConnectionState';
	import { showToast } from '$lib/toast';
	import Notice from '$lib/components/ui/Notice.svelte';
	import { loadFirstSteps } from './load';
	import { forgetPlan, keptPlan, type Plan } from './plan';

	let { server, onend }: { server: string; onend: () => void } = $props();
	/** Said once per visit that it stopped elsewhere. */
	const notNow = $derived(`wabi.setupElsewhere.notNow:${server}`);
	const builder = () => import('./build');

	let unbuilt = $state.raw<{ plan: Plan; Steps: Awaited<ReturnType<typeof loadFirstSteps>> } | null>(null);
	let elsewhere = $state<'half' | 'none' | null>(null);
	let finishing = $state(false);

	$effect(() => {
		const handle = $currentUser?.handle;
		if (!$connected || unbuilt || elsewhere) return;
		const kept = keptPlan(localStorage, server);
		// Somebody else's answers on a device they share are no plan for this owner.
		if (!kept || (handle && kept.answers.handle !== handle)) {
			if (sessionStorage.getItem(notNow)) return;
			void builder().then((build) => build.stoppedElsewhere(server)).then((how) => { elsewhere = how; }, () => { /* asked again at the next visit */ });
			return;
		}
		if (kept.seen) { void finishOwnerSetup(server).then((noted) => { if (noted) { forgetPlan(localStorage, server); over(); } }); return; }
		// Whoever is signed in has the account.
		const plan: Plan = { ...kept, done: [...new Set([...kept.done, 'account' as const])] };
		void loadFirstSteps($currentLocale).then((Steps) => { unbuilt = { plan, Steps }; }, () => showToast($_('owner_reminder.not_loaded'), 'error'));
	});
	$effect(() => {
		communityRulesWait.set(unbuilt !== null);
		return () => communityRulesWait.set(false);
	});
	function over(): void {
		if ($setupWaits === server) setupWaits.set(null);
		onend();
	}
	function built(): void {
		unbuilt = null;
		// Written by themselves a moment ago, so nobody has to read them out to them.
		communityRulesOpen.set(false);
		over();
	}
	async function finish(goOn: boolean): Promise<void> {
		if (!elsewhere || finishing) return;
		finishing = true;
		try {
			if (goOn) await (await builder()).finishHere(server, elsewhere, $_('owner_reminder.first_channel'));
			try { sessionStorage.setItem(notNow, '1'); } catch { /* it is said again after the next loading */ }
			elsewhere = null;
			if (await finishOwnerSetup(server)) over();
		} catch { showToast($_('owner_reminder.stopped_failed'), 'error'); }
		finally { finishing = false; }
	}
</script>

{#if elsewhere}
	<div class="owner-reminder">
		<Notice tone="info" icon="server" title={$_('owner_reminder.stopped_title')} text={$_(`owner_reminder.stopped_${elsewhere}`)}>
			{#snippet actions()}
				<button type="button" class="w-btn w-btn--sm" disabled={finishing} aria-busy={finishing} onclick={() => void finish(true)}>{$_('owner_reminder.go_on')}</button>
				<button type="button" class="w-btn w-btn--quiet w-btn--sm" disabled={finishing} onclick={() => void finish(false)}>{$_('owner_reminder.leave')}</button>
			{/snippet}
		</Notice>
	</div>
{/if}
{#if unbuilt}<div class="unbuilt" use:portal><unbuilt.Steps {server} resume={unbuilt.plan} ondone={built} onsignin={() => location.reload()} /></div>{/if}

<style>
	/* Over every window: what the app shows a newcomer waits behind it. */
	.unbuilt { position: fixed; z-index: calc(var(--z-modal, 1500) + 10); inset: 0; }
</style>
