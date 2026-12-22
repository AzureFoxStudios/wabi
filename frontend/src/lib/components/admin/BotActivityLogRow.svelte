<script lang="ts">
	/**
	 * Server Center › Privacy: whether the owner's bot activity log names private chats. Its own
	 * row with its own save; the page's Save button does not cover it. Admins read it.
	 */
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { getAdminPolicy, saveAdminPolicy } from '$lib/api/admin';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { getAuthToken } from '$lib/authSession';
	import { botLogSaveNoteKey, keepsPrivateChatIds } from '$lib/botActivityLog';
	import { activeServerUrl } from '$lib/serverUrl';
	import { currentUser } from '$lib/socket';
	import Switch from '../ui/Switch.svelte';

	const uid = $props.id();
	let view = $state<'loading' | 'ready' | 'error'>('loading');
	let on = $state(false);
	let saving = $state(false);
	let note = $state<{ key: string; error: boolean } | null>(null);
	/** Re-mounts the Switch after a save, so that it always shows the server's value. */
	let switchKey = $state(0);
	let gone = false;

	const isOwner = $derived($currentUser?.highestRole === 'owner');
	const isStaff = $derived(isOwner || $currentUser?.highestRole === 'admin');

	// The stage re-mounts this row for another server, account or role, so one load is enough.
	onMount(() => { void load(); return () => { gone = true; }; });

	async function load(): Promise<void> {
		view = 'loading';
		try {
			const token = isStaff ? getAuthToken($activeServerUrl) : null;
			if (!token) throw new Error('signed out');
			const answer = await getAdminPolicy<unknown>(token, 'bot_activity_log');
			if (gone) return;
			on = keepsPrivateChatIds(answer.config);
			view = 'ready';
		} catch {
			if (gone) return;
			on = false;
			view = 'error';
		}
		switchKey += 1;
	}

	async function save(keep: boolean): Promise<void> {
		if (!isOwner || saving || view !== 'ready') return;
		saving = true;
		note = null;
		let result = { key: 'pc.botlog_saved', error: false };
		try {
			const server = $activeServerUrl;
			await ensureFreshAccessToken(server);
			const token = getAuthToken(server);
			if (gone) return;
			if (!token) throw new Error('signed out');
			await saveAdminPolicy(token, 'bot_activity_log', { keepPrivateChatIds: keep });
		} catch (error) {
			result = { key: botLogSaveNoteKey(error), error: true };
		}
		if (gone) return;
		await load();
		saving = false;
		note = result;
	}
</script>

{#if isStaff}
	<section class="bot-log" aria-labelledby="{uid}-label" aria-busy={view === 'loading' || saving}>
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="{uid}-label">{$_('pc.botlog_label')}</p>
				<p class="w-srow__hint" id="{uid}-hint">{$_(isOwner ? 'pc.botlog_hint' : 'pc.botlog_hint_admin')}{#if isOwner}{' '}{$_('pc.botlog_no_screen')}{/if}</p>
			</div>
			<div class="w-srow__control">
				{#if isOwner}
					{#key switchKey}<Switch labelledby="{uid}-label" describedby="{uid}-hint" checked={on} disabled={saving || view !== 'ready'} onchange={(keep) => void save(keep)} />{/key}
				{:else if view === 'ready'}<span>{$_(on ? 'pc.botlog_on' : 'pc.botlog_off')}</span>{/if}
			</div>
		</div>
		{#if saving}<p role="status">{$_('pc.botlog_saving')}</p>
		{:else if view === 'error'}<p class="is-error" role="alert">{$_('pc.botlog_load_failed')} <button type="button" class="w-btn w-btn--quiet" onclick={() => void load()}>{$_('pc.botlog_retry')}</button></p>
		{:else if note}<p class:is-error={note.error} role={note.error ? 'alert' : 'status'}>{$_(note.key)}</p>{/if}
	</section>
{/if}

<style>
	.bot-log { display: grid; gap: 10px; margin-top: 18px; padding: 20px; border: var(--w-bw, 1px) solid var(--w-line); border-radius: calc(14px * var(--w-rs, 1)); background: var(--w-bg2); color: var(--w-text); font: 400 calc(13.5px * var(--w-fs, 1))/1.5 var(--w-sans); }
	.bot-log > .w-srow { padding-block: 0; border: 0; }
	p { margin: 0; }
	.is-error { color: var(--w-danger); }
	@media (max-width: 640px) { .bot-log { padding: 14px; } }
</style>
