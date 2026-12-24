<script lang="ts">
	/**
	 * Admin › Storage: "Files open from a plain link" and the longest life of a signed link. Only the
	 * owner changes them; admins see them. Turning plain links off asks once more and says what stops
	 * working; turning them on, or making links last longer, asks for the owner's password.
	 */
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { currentUser, users, serverMembers, socket } from '$lib/socket';
	import { activeServerUrl } from '$lib/serverUrl';
	import { getAuthToken } from '$lib/authSession';
	import { getApiBase } from '$lib/api/utils';
	import { getAdminPolicy, saveAdminPolicy } from '$lib/api/admin';
	import { requestStepupToken } from '$lib/api/stepup';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { passwordWaitOf } from '$lib/passwordWait';
	import Switch from '../ui/Switch.svelte';
	import { lifetimeRange, needsStepUp, readUploadLinks, saveFailure, validateLinkHours, type UploadLinksState } from './uploadLinksRow';

	type Change = { plainLinksWork?: boolean; linkHours?: number };

	let rules = $state<UploadLinksState | null>(null);
	let loading = $state(true);
	let failed = $state(false);
	let saving = $state(false);
	let note = $state<{ text: string; error: boolean } | null>(null);
	/** A change that waits for "yes, turn off" or for the password. */
	let pending = $state<Change | null>(null);
	let password = $state('');
	let hoursText = $state('');
	/** Mounts the switch anew, so it always shows the server's value. */
	let switchKey = $state(0);
	let passwordInput = $state<HTMLInputElement | null>(null);
	let confirmButton = $state<HTMLButtonElement | null>(null);
	let request = 0;

	const isOwner = $derived($currentUser?.highestRole === 'owner');
	const damaged = $derived(rules !== null && rules.fileState !== 'ok');
	const typedHours = $derived(rules ? validateLinkHours(hoursText, rules.bounds) : null);
	const shownHours = $derived(typedHours ?? rules?.linkHours ?? 0);
	const range = $derived(lifetimeRange(shownHours));
	const asksPassword = $derived(Boolean(pending && rules && needsStepUp(rules, pending)));
	const when = (at: string | null) => { const date = new Date(at ?? NaN); return Number.isNaN(date.getTime()) ? '?' : date.toLocaleString(); };
	const changedBy = $derived.by(() => {
		const id = rules?.changedBy ?? null;
		return id === null ? '' : [$currentUser, ...$users, ...$serverMembers].find((user) => user?.dbUserId === id)?.username || `#${id}`;
	});

	async function load(): Promise<void> {
		const ticket = ++request;
		const server = $activeServerUrl;
		failed = false;
		try {
			await ensureFreshAccessToken(server);
			const bearer = getAuthToken(server);
			if (!bearer) throw new Error('signed out');
			const read = readUploadLinks(await getAdminPolicy<unknown>(bearer, 'upload_links'));
			if (ticket !== request) return;
			if (!read) throw new Error('unexpected answer');
			rules = read;
			hoursText = String(read.linkHours);
		} catch (error) {
			if (ticket !== request) return;
			console.warn('[Admin] file link settings could not be loaded:', error);
			failed = true;
		} finally {
			if (ticket === request) { loading = false; switchKey += 1; }
		}
	}

	onMount(() => {
		void load();
		// Another owner session changed it. What is typed here is not taken away.
		let bound: { on: (event: string, run: () => void) => void; off: (event: string, run: () => void) => void } | null = null;
		const changed = () => { if (!saving && !pending) void load(); };
		const stop = socket.subscribe((next) => {
			bound?.off('upload-links-updated', changed);
			bound = next ?? null;
			bound?.on('upload-links-updated', changed);
		});
		return () => { stop(); bound?.off('upload-links-updated', changed); password = ''; request += 1; };
	});

	function ask(change: Change): void {
		if (!rules || !isOwner || saving) return;
		note = null;
		password = '';
		if (needsStepUp(rules, change) || change.plainLinksWork === false) {
			pending = change;
			queueMicrotask(() => (passwordInput ?? confirmButton)?.focus());
			return;
		}
		void save(change, '');
	}

	function cancel(): void {
		pending = null;
		password = '';
		hoursText = String(rules?.linkHours ?? '');
		switchKey += 1;
	}

	function applyPending(event: SubmitEvent): void {
		event.preventDefault();
		if (!pending) return;
		// The password is spent on this one check and never kept.
		const spent = password;
		password = '';
		if (asksPassword && !spent) return;
		void save(pending, spent);
	}

	function saveHours(event: SubmitEvent): void {
		event.preventDefault();
		if (!rules) return;
		if (typedHours === null) {
			note = { text: $_('upload_links.hours_invalid', { values: { min: rules.bounds.min, max: rules.bounds.max } }), error: true };
			return;
		}
		if (typedHours !== rules.linkHours || damaged) ask({ linkHours: typedHours });
	}

	async function save(change: Change, ownPassword: string): Promise<void> {
		const server = $activeServerUrl;
		const step = rules !== null && needsStepUp(rules, change);
		saving = true;
		note = null;
		try {
			await ensureFreshAccessToken(server);
			const bearer = getAuthToken(server);
			if (!bearer) throw new Error('signed out');
			const stepup = step ? await requestStepupToken(getApiBase(), bearer, ownPassword) : undefined;
			await saveAdminPolicy(bearer, 'upload_links', change, stepup);
			pending = null;
			note = { text: $_('upload_links.saved'), error: false };
		} catch (error) {
			console.warn('[Admin] file link settings could not be saved:', error);
			const wait = passwordWaitOf(error);
			const failure = saveFailure(error);
			// Only a wrong password, or the wait after too many, leaves the form open.
			if (step && (wait || failure === 'wrong_password')) {
				note = { text: wait || $_('upload_links.wrong_password'), error: true };
				saving = false;
				return;
			}
			pending = null;
			note = { text: $_(`policy_switch.${failure === 'refused' ? 'refused' : 'unsure'}`), error: true };
		}
		saving = false;
		if (server === $activeServerUrl) await load();
	}
</script>

<section class="sc-panel upload-links" aria-labelledby="upload-links-title" aria-busy={loading || saving}>
	<h3 id="upload-links-title">{$_('upload_links.title')}</h3>
	<p>{$_('upload_links.truth')}</p>
	{#if loading}
		<p role="status">{$_('policy_switch.loading')}</p>
	{:else if failed || !rules}
		<p class="is-error" role="alert">
			{$_('policy_switch.load_failed')}
			<button type="button" class="w-btn w-btn--sm" onclick={() => void load()}>{$_('common.retry')}</button>
		</p>
	{:else}
		{#if damaged}
			<p class="damage" role="alert">
				{$_(rules.fileState === 'unreadable' ? 'upload_links.unreadable' : 'upload_links.malformed')}
				{$_(isOwner ? 'upload_links.repair_owner' : 'upload_links.repair_admin')}
			</p>
		{/if}
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="plain-links-label">{$_('upload_links.plain_label')}</p>
				<p class="w-srow__hint" id="plain-links-hint">{$_('upload_links.plain_hint')}</p>
			</div>
			<div class="w-srow__control">
				{#key switchKey}
					<Switch
						labelledby="plain-links-label"
						describedby="plain-links-hint plain-links-count"
						checked={pending?.plainLinksWork ?? rules.plainLinksWork}
						disabled={!isOwner || saving || pending !== null}
						onchange={(on: boolean) => ask({ plainLinksWork: on })}
					/>
				{/key}
			</div>
		</div>
		<p id="plain-links-count" class:warn={rules.plainLinksWork && rules.plainRequests > 0}>
			{$_('upload_links.count', { values: { count: rules.plainRequests.toLocaleString(), since: when(rules.countingSince) } })}
			{#if rules.lastPlainRequestAt}{$_('upload_links.count_last', { values: { when: when(rules.lastPlainRequestAt) } })}{/if}
			{$_('upload_links.count_advice')}
		</p>
		<form class="hours" onsubmit={saveHours}>
			<label for="link-hours">{$_('upload_links.hours_label')}</label>
			<div class="hours-field">
				<input class="w-field" id="link-hours" type="number" inputmode="numeric" min={rules.bounds.min} max={rules.bounds.max} step="1" bind:value={() => hoursText, (value) => (hoursText = String(value ?? ''))}
					aria-describedby="link-hours-range link-hours-hint" aria-invalid={typedHours === null} disabled={!isOwner || saving || pending !== null} />
				<span>{$_('upload_links.hours_unit')}</span>
				{#if isOwner}<button type="submit" class="w-btn w-btn--sm" disabled={saving || pending !== null || (typedHours === rules.linkHours && !damaged)}>{$_('common.save')}</button>{/if}
			</div>
			<p id="link-hours-range" class="now">
				{typedHours === null
					? $_('upload_links.hours_invalid', { values: { min: rules.bounds.min, max: rules.bounds.max } })
					: $_('upload_links.hours_range', { values: { from: range.from.toLocaleString(), to: range.to.toLocaleString() } })}
			</p>
			<p id="link-hours-hint">{$_('upload_links.hours_hint', { values: { min: rules.bounds.min, max: rules.bounds.max, default: rules.bounds.default } })}</p>
		</form>
		{#if pending}
			<form class="confirm" onsubmit={applyPending}>
				<p class="now">{$_(pending.plainLinksWork === false ? 'upload_links.confirm_off' : pending.plainLinksWork ? 'upload_links.confirm_on' : 'upload_links.confirm_longer')}</p>
				{#if asksPassword}
					<label>{$_('upload_links.password')}<input class="w-field" bind:this={passwordInput} type="password" name="upload-links-password" autocomplete="current-password" bind:value={password} disabled={saving} required /></label>
				{/if}
				<div class="confirm-actions">
					<button type="button" class="w-btn w-btn--sm" onclick={cancel} disabled={saving}>{$_('common.cancel')}</button>
					<button bind:this={confirmButton} type="submit" class="w-btn w-btn--sm w-btn--primary" disabled={saving || (asksPassword && !password)}>
						{$_(pending.plainLinksWork === false ? 'upload_links.do_off' : pending.plainLinksWork ? 'upload_links.do_on' : 'upload_links.do_longer')}
					</button>
				</div>
			</form>
		{/if}
		{#if !isOwner}<p>{$_('policy_switch.owner_only')}</p>{/if}
		{#if changedBy}<p>{$_('policy_switch.changed', { values: { name: changedBy, when: when(rules.changedAt) } })}</p>{/if}
		{#if saving}
			<p role="status">{$_('policy_switch.saving')}</p>
		{:else if note}
			<p class:is-error={note.error} role={note.error ? 'alert' : 'status'}>{note.text}</p>
		{/if}
	{/if}
</section>

<style>
	p {
		margin: 0;
		max-width: 68ch;
		color: var(--w-mute);
		font: var(--w-t-small);
		overflow-wrap: anywhere;
		text-wrap: pretty;
	}
	.w-srow {
		min-height: 0;
		padding: 0;
		border: 0;
	}
	.w-srow__label {
		color: var(--w-text);
		font: var(--w-t-label);
	}
	.now,
	.warn {
		color: var(--w-text);
	}
	.is-error {
		color: var(--w-danger);
	}
	/* A remark beside the subject: a rule at its edge, never a box. */
	.damage {
		padding-left: 12px;
		border-left: 2px solid var(--w-danger);
		color: var(--w-danger);
	}
	.hours,
	.confirm,
	.confirm label {
		display: grid;
		gap: 6px;
	}
	.hours {
		padding-top: 12px;
	}
	label {
		color: var(--w-text);
		font: var(--w-t-ui);
	}
	.hours-field,
	.confirm-actions {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
	}
	.hours-field span {
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.hours-field input {
		width: 96px;
	}
	.confirm {
		gap: 12px;
		padding-left: 12px;
		border-left: 2px solid var(--w-line-strong);
	}
	.confirm input {
		max-width: 320px;
	}
</style>
