<!--
	Something another app shared into Wabi: looked for when the app opens (and, in the Android app,
	each time it comes back to the front), kept on this device until the person is signed in, then
	shown once in SharedInDialog. See share/sharedInbox.ts for the rules.
-->
<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { toast } from '$lib/toast';
	import { currentUser } from '$lib/presenceStore';
	import { get } from 'svelte/store';
	import { getServerUrl } from '$lib/serverUrl';
	import { openChannel } from '$lib/channelNavigation';
	import { isAndroidApp, takeAndroidShares } from './androidShare';
	import { claimShared, dropShared, keepShared, takeShareResult, waitingShared, type SharedItem } from './sharedInbox';
	import { sharedIntoRoom } from './sharedIntoRoom';

	let { loggedIn }: { loggedIn: boolean } = $props();

	let items = $state.raw<SharedItem[]>([]);
	let saidWaiting = false;
	const me = $derived(loggedIn && $currentUser ? `${getServerUrl()} ${$currentUser.dbUserId || $currentUser.id}` : null);
	const current = $derived(me ? (items.find((item) => !elsewhere.has(item.id)) ?? null) : null);
	/** On the way to a message box, or checked and somebody else's: not to be shown. */
	let elsewhere = $state.raw(new Set<string>());
	let checked = $state<string | null>(null);
	const shown = $derived(checked === me ? current : null);

	// These two show on the sign-in page too, so they are among its words (`app_page`).
	const sayLost = () => toast($_('app_page.shared_lost'), { tone: 'error', timeout: 10_000 });

	async function look(expected = false): Promise<void> {
		try {
			const { items: waiting, lost } = await waitingShared();
			items = waiting;
			if (lost || (expected && !waiting.length)) sayLost();
		} catch (error) {
			console.warn('[share] the shared items could not be read:', error);
			if (expected) sayLost();
		}
	}

	// Before anything is shown: what another account on this device has seen is not for this one.
	$effect(() => {
		if (!me) { sharedIntoRoom.set(null); elsewhere = new Set(); checked = null; return; }
		const waiting = items, account = me;
		untrack(() => {
			const { mine, others, waiting: forAnotherServer } = claimShared(waiting, account);
			if (others.length || forAnotherServer.length) items = mine;
			if (others.length) { for (const item of others) forget(item.id); sayLost(); }
			checked = account;
		});
	});

	let asking: Promise<void> | null = null;
	function askAndroid(): Promise<void> {
		asking ??= takeAndroidShares(keepShared)
			.then(async ({ taken, lost }) => {
				if (lost) sayLost();
				if (!taken) return;
				await look(true);
				if (!loggedIn && items.length) toast($_('app_page.shared_sign_in_first'), { timeout: 15_000 });
			})
			.catch((error) => console.warn('[share] the phone did not answer:', error))
			.finally(() => { asking = null; });
		return asking;
	}

	// Read again at every sign-in and sign-out: a sign-out by hand throws the shared items away.
	let expected = false;
	$effect(() => {
		const signedIn = loggedIn;
		void untrack(async () => {
			const first = expected;
			expected = false;
			await look(first);
			if (signedIn || loggedIn || saidWaiting || !items.length) return;
			saidWaiting = true;
			toast($_('app_page.shared_sign_in_first'), { timeout: 15_000 });
		});
	});

	// In the setup, before the effect above reads the items for the first time.
	const result = takeShareResult();
	if (result === 'lost') sayLost();
	expected = result === 'kept';

	onMount(() => {
		if (!isAndroidApp()) return;
		const back = () => { if (document.visibilityState === 'visible') void askAndroid(); };
		void askAndroid();
		document.addEventListener('visibilitychange', back);
		window.addEventListener('focus', back);
		return () => { document.removeEventListener('visibilitychange', back); window.removeEventListener('focus', back); };
	});

	function forget(id: string): void {
		items = items.filter((item) => item.id !== id);
		void dropShared(id).catch((error) => console.warn('[share] could not delete a shared item:', error));
	}

	function choose(id: string, channelId: string, text: string, files: File[]): void {
		const back = () => { elsewhere = new Set([...elsewhere].filter((other) => other !== id)); };
		// One still on its way to a room that never opened is asked about again.
		get(sharedIntoRoom)?.back();
		elsewhere = new Set(elsewhere).add(id);
		// Kept on the device until a message box really holds it.
		sharedIntoRoom.set({ id, channelId, text, files, taken: () => forget(id), back });
		openChannel(channelId);
	}
</script>

{#if shown}
	{#await import('./SharedInDialog.svelte') then { default: SharedInDialog }}
		{#key shown.id}
			<SharedInDialog item={shown} oncancel={() => forget(shown.id)} onchoose={(channelId, text, files) => choose(shown.id, channelId, text, files)} />
		{/key}
	{/await}
{/if}
