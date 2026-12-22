<script lang="ts">
	/**
	 * Admin › Channels: what rooms without their own setting are (AI space or human space), whether
	 * admins may mark rooms, and the way out when the settings cannot be read. Only the owner
	 * changes them; admins read them. A single room is marked in that room's own settings.
	 */
	import { _ } from '$lib/i18n';
	import { currentUser } from '$lib/socket';
	import { activeServerUrl } from '$lib/serverUrl';
	import { getAuthToken } from '$lib/authSession';
	import { saveAdminPolicy } from '$lib/api/admin';
	import { confirmAction } from '$lib/confirm';
	import { watchAiSpaces } from '$lib/aiSpaceEvents';
	import {
		canReset, loadServerAiSpaces, resetAiSpaces, roomsChangedByDefault, saveProblem, saveServerAiSpaceDefault, spaceWord,
		type AiSpaceRequest, type ServerAiSpaces, type SpaceMode
	} from '$lib/aiSpaceChoice';
	import Select from '../ui/Select.svelte';
	import Switch from '../ui/Switch.svelte';

	let spaces = $state<ServerAiSpaces | null>(null);
	let loadFailed = $state(false);
	let saving = $state(false);
	let note = $state<{ text: string; error: boolean } | null>(null);
	/** Re-mounts the controls after a cancel or a save, so they show the server's value. */
	let controlKey = $state(0);
	let ticket = 0;

	const role = $derived($currentUser?.highestRole);
	const isOwner = $derived(role === 'owner');
	const isStaff = $derived(isOwner || role === 'admin');
	const options = $derived([{ value: 'ai', label: spaceWord($_, 'ai') }, { value: 'human', label: spaceWord($_, 'human') }]);

	async function refresh(server: string): Promise<void> {
		const mine = ++ticket;
		const token = getAuthToken(server);
		if (!token) return;
		try {
			const answer = await loadServerAiSpaces({ server, token });
			if (mine !== ticket) return;
			spaces = answer;
			loadFailed = answer.state === 'unknown';
		} catch {
			if (mine !== ticket) return;
			spaces = null;
			loadFailed = true;
		}
		controlKey += 1;
	}

	$effect(() => {
		const server = $activeServerUrl;
		if (!server || !isStaff) return;
		ticket += 1;
		spaces = null;
		loadFailed = false;
		note = null;
		return watchAiSpaces(() => void refresh(server));
	});

	async function save(change: (request: AiSpaceRequest) => Promise<unknown>): Promise<void> {
		if (!isOwner || saving) return;
		const server = $activeServerUrl;
		saving = true;
		note = null;
		try {
			const token = getAuthToken(server);
			if (!token) throw new Error('');
			await change({ server, token });
			if (server === $activeServerUrl) note = { text: $_('ai_space.saved'), error: false };
		} catch (error) {
			console.warn('[Admin] AI space setting save failed:', error);
			if (server === $activeServerUrl) note = { text: saveProblem($_, error), error: true };
		} finally {
			saving = false;
			if (server === $activeServerUrl) await refresh(server);
		}
	}

	async function chooseDefault(value: string): Promise<void> {
		const next = value as SpaceMode;
		const server = $activeServerUrl;
		if (!spaces || spaces.state !== 'ready' || spaces.default === next) return;
		const count = roomsChangedByDefault(spaces, next);
		const human = next === 'human';
		const confirmed = await confirmAction({
			title: $_('ai_space.confirm_title'),
			body: $_(human ? 'ai_space.default_close' : 'ai_space.default_open', { values: { count } }),
			confirm: $_(human ? 'ai_space.human' : 'ai_space.ai')
		});
		// Agreed for the server it was asked about, not one switched to meanwhile.
		if (server !== $activeServerUrl) return;
		if (confirmed) await save((request) => saveServerAiSpaceDefault(request, next));
		else controlKey += 1;
	}

	async function reset(): Promise<void> {
		const server = $activeServerUrl;
		const confirmed = await confirmAction({ title: $_('ai_space.reset'), body: $_('ai_space.reset_body'), confirm: $_('ai_space.reset'), danger: true });
		if (confirmed && server === $activeServerUrl) await save((request) => resetAiSpaces(request));
	}
</script>

{#if isStaff}
	<section class="ai-row" aria-labelledby="ai-spaces-title" aria-busy={saving}>
		<h3 id="ai-spaces-title">{$_('ai_space.row_title')}</h3>
		{#if spaces?.state === 'unreadable'}
			<p class="ai-note is-error" role="alert">{$_(isOwner ? 'ai_space.unreadable_owner' : 'ai_space.unreadable')}</p>
			{#if canReset(role, spaces.state)}<button type="button" class="w-btn w-btn--danger" onclick={() => void reset()} disabled={saving}>{$_('ai_space.reset')}</button>{/if}
		{:else if spaces?.state === 'ready'}
			<div class="w-srow">
				<div class="w-srow__text">
					<p class="w-srow__label">{$_('ai_space.row_default')}</p>
					<p class="w-srow__hint">{$_('ai_space.row_default_hint')}</p>
				</div>
				<div class="w-srow__control">
					{#if isOwner}
						{#key controlKey}<Select ariaLabel={$_('ai_space.row_default')} {options} value={spaces.default} onchange={(value) => void chooseDefault(value)} disabled={saving} align="end" />{/key}
					{:else}<span class="ai-fact">{spaceWord($_, spaces.default)}</span>{/if}
				</div>
			</div>
			<div class="w-srow">
				<div class="w-srow__text">
					<p class="w-srow__label" id="ai-admins-label">{$_('ai_space.row_admins')}</p>
					<p class="w-srow__hint" id="ai-admins-hint">{$_(isOwner ? 'ai_space.row_admins_hint' : 'ai_space.row_owner_only')}</p>
				</div>
				<div class="w-srow__control">
					{#if isOwner}
						{#key controlKey}
							<Switch
								labelledby="ai-admins-label"
								describedby="ai-admins-hint"
								checked={spaces.adminsMayMark}
								disabled={saving}
								onchange={(on) => void save(({ token }) => saveAdminPolicy(token, 'ai_space_marking', { adminsMayMark: on }))}
							/>
						{/key}
					{:else}<span class="ai-fact">{$_(spaces.adminsMayMark ? 'ai_space.on' : 'ai_space.off')}</span>{/if}
				</div>
			</div>
		{:else if loadFailed}
			<p class="ai-note is-error" role="alert">{$_('ai_space.load_failed')} <button type="button" class="w-btn w-btn--quiet" onclick={() => void refresh($activeServerUrl)}>{$_('ai_space.retry')}</button></p>
		{:else}
			<span class="w-skel" aria-hidden="true"></span>
		{/if}
		{#if saving}<p class="ai-note" role="status">{$_('ai_space.saving')}</p>
		{:else if note}<p class="ai-note" class:is-error={note.error} role={note.error ? 'alert' : 'status'}>{note.text}</p>{/if}
	</section>
{/if}

<style>
	.ai-row { display: grid; gap: 10px; padding: 20px; margin-bottom: 18px; border: var(--w-bw, 1px) solid var(--w-line); border-radius: calc(14px * var(--w-rs, 1)); background: var(--w-bg2); }
	.ai-row > .w-btn { justify-self: start; }
	h3 { margin: 0; font: 600 calc(18px * var(--w-fs, 1))/1.2 var(--w-serif); color: var(--w-text); }
	.ai-note { margin: 0; color: var(--w-mute); font: 400 calc(13px * var(--w-fs, 1))/1.5 var(--w-sans); }
	.ai-note.is-error { color: var(--w-danger); }
	.ai-fact { color: var(--w-text); font: 500 calc(13.5px * var(--w-fs, 1)) var(--w-sans); }
</style>
