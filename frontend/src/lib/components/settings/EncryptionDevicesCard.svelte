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
	import { MAX_DEVICES, STALE_AFTER_DAYS, lastSeenWords, staleDevices } from '$lib/e2eeDevices';
	import { askForKeyAgain } from '$lib/dm/dmE2eeState';
	import { E2eeElsewhereError } from '$lib/e2eeSendFailure';
	import { _ } from '$lib/i18n';
	import Icon from '../ui/Icon.svelte';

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
	// Somebody came to make room: what was not opened for the longest stands first.
	const noPlace = $derived(devices.length >= MAX_DEVICES && others.length === devices.length);
	const listed = $derived(noPlace ? [...devices].reverse() : devices);

	async function refresh() {
		const run = ++sequence;
		phase = 'loading';
		try {
			const next = await listMyE2eeDevices();
			if (run !== sequence) return;
			devices = next;
			confirmId = ''; // it was asked about the list from before
			phase = 'ready';
		} catch (error) {
			if (run !== sequence) return;
			console.warn('[e2ee] device list failed:', error);
			phase = 'error';
		}
	}

	$effect(() => {
		if (scope !== $activeServerUrl) { scope = $activeServerUrl; confirmId = ''; editing = false; notice = ''; failure = ''; void refresh(); }
	});
	onMount(() => () => { sequence++; });

	function nameOf(device: MyE2eeDevice): string {
		return device.label?.trim() || $_('device_keys.unnamed');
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
				? $_('device_keys.removed_some', { values: { done: removed, count: targets.length } })
				: $_('device_keys.remove_failed');
		} finally {
			confirmId = '';
			if (removed) await askForKeyAgain(others.length === devices.length).catch((error) => console.warn('[e2ee] no key yet:', error));
			await refresh();
			busyId = '';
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
			if (!(error instanceof E2eeElsewhereError)) failure = $_('device_keys.rename_failed');
		} finally {
			busyId = '';
		}
	}
</script>

<section class="settings-block" aria-labelledby="privacy-device-keys">
	<h3 class="settings-block__title" id="privacy-device-keys">{$_('device_keys.title')}</h3>
	<p class="settings-block__hint">
		{$_('device_keys.about', { values: { count: MAX_DEVICES } })}
	</p>

	{#if phase === 'loading' && !devices.length}
		<p class="settings-block__hint" role="status">{$_('device_keys.loading')}</p>
	{:else if phase === 'error'}
		<div class="w-notice" role="alert">
			<Icon name="alert" size={16} />
			<p class="w-notice__title">{$_('device_keys.load_failed')}</p>
			<div class="w-notice__actions">
				<button type="button" class="w-btn w-btn--sm" onclick={() => void refresh()}>{$_('device_keys.retry')}</button>
			</div>
		</div>
	{:else if !devices.length}
		<p class="settings-block__hint">{$_('device_keys.none')}</p>
	{:else}
		{#if noPlace}
			<div class="w-notice" role="status">
				<Icon name="alert" size={16} />
				<p class="w-notice__title">{$_('device_keys.full_title')}</p>
				<p class="w-notice__text">{$_('device_keys.list_full', { values: { count: MAX_DEVICES } })}</p>
			</div>
		{/if}
		<div class="w-srows device-keys" aria-busy={phase === 'loading'}>
			{#each listed as device (device.deviceId)}
				<div class="w-srow">
					<div class="w-srow__text">
						{#if device.current && editing}
							<form class="device-keys__rename" onsubmit={saveName}>
								<label class="sr-only" for="device-key-name">{$_('device_keys.name')}</label>
								<input id="device-key-name" class="w-field" maxlength="80" bind:value={draftName} />
								<button type="submit" class="w-btn w-btn--sm" disabled={busyId === 'rename' || !draftName.trim()}>{$_('device_keys.save')}</button>
								<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={() => (editing = false)}>{$_('device_keys.cancel')}</button>
							</form>
						{:else}
							<p class="w-srow__label">
								{nameOf(device)}
								{#if device.current}<span class="w-tag">{$_('device_keys.this_device')}</span>{/if}
							</p>
						{/if}
						<p class="w-srow__hint">
							{$_('device_keys.dates', { values: { opened: lastSeenWords(device.lastSeenAt, undefined, $_), added: lastSeenWords(device.createdAt, undefined, $_) } })}
							{#if device.fingerprint}· <span class="device-keys__print" title={$_('device_keys.fingerprint')}>{device.fingerprint}</span>{/if}
						</p>
					</div>
					<div class="w-srow__control">
						{#if device.current}
							{#if !editing}
								<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={() => startRename(device)}>{$_('device_keys.rename')}</button>
							{/if}
						{:else if confirmId === device.deviceId}
							<button type="button" class="w-btn w-btn--danger w-btn--sm" disabled={Boolean(busyId)}
								onclick={() => void remove([device], $_('device_keys.removed', { values: { name: nameOf(device) } }))}>{$_('device_keys.remove')}</button>
							<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={() => (confirmId = '')}>{$_('device_keys.keep')}</button>
						{:else}
							<button type="button" class="w-btn w-btn--quiet w-btn--sm" disabled={Boolean(busyId)}
								onclick={() => (confirmId = device.deviceId)}>{$_('device_keys.remove_ask')}</button>
						{/if}
					</div>
				</div>
			{/each}
		</div>

		{#if others.length}
			<p class="settings-block__hint">
				{$_('device_keys.removing')}
			</p>
			<div class="device-keys__bulk">
				{#if stale.length}
					{#if confirmId === '*stale'}
						<button type="button" class="w-btn w-btn--danger w-btn--sm" disabled={Boolean(busyId)}
							onclick={() => void remove(stale, $_('device_keys.removed_stale', { values: { count: stale.length } }))}>
							{$_('device_keys.remove_stale', { values: { count: stale.length, days: STALE_AFTER_DAYS } })}
						</button>
						<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={() => (confirmId = '')}>{$_('device_keys.keep')}</button>
					{:else}
						<button type="button" class="w-btn w-btn--sm" disabled={Boolean(busyId)} onclick={() => (confirmId = '*stale')}>
							{$_('device_keys.remove_stale', { values: { count: stale.length, days: STALE_AFTER_DAYS } })}…
						</button>
					{/if}
				{/if}
				{#if others.length > 1}
					{#if confirmId === '*others'}
						<button type="button" class="w-btn w-btn--danger w-btn--sm" disabled={Boolean(busyId)}
							onclick={() => void remove(others, $_('device_keys.removed_others'))}>
							{$_('device_keys.remove_others', { values: { count: others.length } })}
						</button>
						<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={() => (confirmId = '')}>{$_('device_keys.keep')}</button>
					{:else}
						<button type="button" class="w-btn w-btn--quiet w-btn--sm" disabled={Boolean(busyId)} onclick={() => (confirmId = '*others')}>
							{$_('device_keys.remove_others_ask')}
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
