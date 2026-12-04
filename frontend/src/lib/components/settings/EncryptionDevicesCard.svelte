<script lang="ts">
	/**
	 * Settings › Privacy & security: the device keys this account holds for experimental
	 * encryption in DMs and groups. A member can see every key, name the one held here, and
	 * remove the ones they no longer use.
	 *
	 * Truth rules (root AGENTS.md, rule 13): this is a list the server keeps and hands out. It is
	 * not key verification, and nothing here says a device is trusted or verified.
	 */
	import { onMount } from 'svelte';
	import { activeServerUrl } from '$lib/serverUrl';
	import { listMyE2eeDevices, removeMyE2eeDevice, renameThisE2eeDevice, type MyE2eeDevice } from '$lib/e2ee';
	import { STALE_AFTER_DAYS, lastSeenWords, staleDevices } from '$lib/e2eeDevices';
	import Icon from '../ui/Icon.svelte';

	const DEVICE_LIMIT = 8;

	let devices = $state<MyE2eeDevice[]>([]);
	let phase = $state<'loading' | 'ready' | 'error'>('loading');
	let busyId = $state('');
	let notice = $state('');
	let failure = $state('');
	let confirmId = $state('');
	let editing = $state(false);
	let draftName = $state('');
	let scope = '';
	let sequence = 0;

	const stale = $derived(staleDevices(devices));
	const others = $derived(devices.filter((device) => !device.current));

	async function refresh() {
		const run = ++sequence;
		phase = 'loading';
		failure = '';
		try {
			const next = await listMyE2eeDevices();
			if (run !== sequence) return;
			devices = next;
			phase = 'ready';
		} catch (error) {
			if (run !== sequence) return;
			console.warn('[e2ee] device list failed:', error);
			phase = 'error';
		}
	}

	$effect(() => {
		if (scope !== $activeServerUrl) { scope = $activeServerUrl; confirmId = ''; editing = false; notice = ''; void refresh(); }
	});
	onMount(() => () => { sequence++; });

	function nameOf(device: MyE2eeDevice): string {
		return device.label?.trim() || 'Unnamed device';
	}

	async function remove(targets: MyE2eeDevice[], done: string) {
		if (!targets.length) return;
		busyId = targets.length === 1 ? targets[0].deviceId : '*';
		failure = '';
		notice = '';
		let removed = 0;
		try {
			for (const device of targets) { await removeMyE2eeDevice(device.deviceId); removed += 1; }
			notice = done;
		} catch (error) {
			console.warn('[e2ee] device removal failed:', error);
			failure = removed
				? `Removed ${removed} of ${targets.length}. The rest could not be removed; try again.`
				: 'That device could not be removed. Try again.';
		} finally {
			busyId = '';
			confirmId = '';
			await refresh();
		}
	}

	function startRename(device: MyE2eeDevice) {
		draftName = nameOf(device);
		editing = true;
		failure = '';
	}

	async function saveName(event: SubmitEvent) {
		event.preventDefault();
		busyId = 'rename';
		failure = '';
		try {
			await renameThisE2eeDevice(draftName);
			editing = false;
			await refresh();
		} catch (error) {
			console.warn('[e2ee] device rename failed:', error);
			failure = 'The name could not be saved. Try again.';
		} finally {
			busyId = '';
		}
	}
</script>

<section class="settings-block" aria-labelledby="privacy-device-keys">
	<h3 class="settings-block__title" id="privacy-device-keys">Your device keys</h3>
	<p class="settings-block__hint">
		Each browser and each installed app keeps its own key for experimental encryption in DMs and groups.
		Changing network, Wi-Fi or hotspot never makes a new one. Clearing site data, a private window,
		another browser or the desktop app does. Up to {DEVICE_LIMIT} can be active at once.
	</p>

	{#if phase === 'loading' && !devices.length}
		<p class="settings-block__hint" role="status">Loading your devices…</p>
	{:else if phase === 'error'}
		<div class="w-notice" role="alert">
			<Icon name="alert" size={16} />
			<p class="w-notice__title">Your devices could not be loaded</p>
			<div class="w-notice__actions">
				<button type="button" class="w-btn w-btn--sm" onclick={() => void refresh()}>Try again</button>
			</div>
		</div>
	{:else if !devices.length}
		<p class="settings-block__hint">No device keys yet. One is made the first time this device opens a DM or group.</p>
	{:else}
		<div class="w-srows device-keys" aria-busy={phase === 'loading'}>
			{#each devices as device (device.deviceId)}
				<div class="w-srow">
					<div class="w-srow__text">
						{#if device.current && editing}
							<form class="device-keys__rename" onsubmit={saveName}>
								<label class="sr-only" for="device-key-name">Device name</label>
								<input id="device-key-name" class="w-field" maxlength="80" bind:value={draftName} />
								<button type="submit" class="w-btn w-btn--sm" disabled={busyId === 'rename' || !draftName.trim()}>Save</button>
								<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={() => (editing = false)}>Cancel</button>
							</form>
						{:else}
							<p class="w-srow__label">
								{nameOf(device)}
								{#if device.current}<span class="w-tag">This device</span>{/if}
							</p>
						{/if}
						<p class="w-srow__hint">
							Last opened {lastSeenWords(device.lastSeenAt)} · added {lastSeenWords(device.createdAt)}
							· <span class="device-keys__print" title="Key fingerprint">{device.fingerprint}</span>
						</p>
					</div>
					<div class="w-srow__control">
						{#if device.current}
							{#if !editing}
								<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={() => startRename(device)}>Rename</button>
							{/if}
						{:else if confirmId === device.deviceId}
							<button type="button" class="w-btn w-btn--danger w-btn--sm" disabled={Boolean(busyId)}
								onclick={() => void remove([device], `Removed ${nameOf(device)}.`)}>Remove</button>
							<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={() => (confirmId = '')}>Keep</button>
						{:else}
							<button type="button" class="w-btn w-btn--quiet w-btn--sm" disabled={Boolean(busyId)}
								onclick={() => (confirmId = device.deviceId)}>Remove…</button>
						{/if}
					</div>
				</div>
			{/each}
		</div>

		{#if others.length}
			<p class="settings-block__hint">
				Removing a device stops it receiving new messages' keys. It cannot be undone, and a removed device makes a
				new key if it opens Wabi again. Your conversations ask for a key update before the next message is sent.
			</p>
			<div class="device-keys__bulk">
				{#if stale.length}
					{#if confirmId === '*stale'}
						<button type="button" class="w-btn w-btn--danger w-btn--sm" disabled={Boolean(busyId)}
							onclick={() => void remove(stale, `Removed ${stale.length} unused ${stale.length === 1 ? 'device' : 'devices'}.`)}>
							Remove {stale.length} not opened in {STALE_AFTER_DAYS} days
						</button>
						<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={() => (confirmId = '')}>Keep</button>
					{:else}
						<button type="button" class="w-btn w-btn--sm" disabled={Boolean(busyId)} onclick={() => (confirmId = '*stale')}>
							Remove {stale.length} not opened in {STALE_AFTER_DAYS} days…
						</button>
					{/if}
				{/if}
				{#if others.length > 1}
					{#if confirmId === '*others'}
						<button type="button" class="w-btn w-btn--danger w-btn--sm" disabled={Boolean(busyId)}
							onclick={() => void remove(others, 'Removed every other device.')}>
							Remove all {others.length} other devices
						</button>
						<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={() => (confirmId = '')}>Keep</button>
					{:else}
						<button type="button" class="w-btn w-btn--quiet w-btn--sm" disabled={Boolean(busyId)} onclick={() => (confirmId = '*others')}>
							Remove all other devices…
						</button>
					{/if}
				{/if}
			</div>
		{/if}
	{/if}

	{#if notice}<p class="settings-block__hint" role="status">{notice}</p>{/if}
	{#if failure}<p class="settings-block__hint device-keys__failure" role="alert">{failure}</p>{/if}
</section>

<style>
	.device-keys__print { font-family: var(--font-mono); color: var(--w-faint); }
	.device-keys__rename { display: flex; flex-wrap: wrap; gap: var(--space-2, 8px); align-items: center; }
	.device-keys__rename :global(.w-field) { flex: 1 1 12rem; min-width: 0; }
	.device-keys__bulk { display: flex; flex-wrap: wrap; gap: var(--space-2, 8px); }
	.device-keys__failure { color: var(--w-danger); }
	.w-srow__label :global(.w-tag) { margin-inline-start: var(--space-2, 8px); }
</style>
