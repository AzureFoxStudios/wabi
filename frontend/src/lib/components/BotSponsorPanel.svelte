<script lang="ts">
	/**
	 * Project › Assistant: whose paid AI each bot of this Project is. The owner marks it; the member
	 * who is marked shares it with this Project. Nobody else sees the panel, unless the server cannot
	 * read these settings, which stops everybody's requests.
	 */
	import { onMount, untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { getAuthToken, onAuthSessionCleared } from '$lib/authSession';
	import { currentUser } from '$lib/presenceIdentity';
	import { getServerUrl } from '$lib/serverUrl';
	import { loadSponsors, resetSponsors, setShared, setSponsor, SponsorError, sponsorRows, type Place, type SponsorEntry, type SponsorMember, type SponsorRow } from './botSponsor';
	import Select from './ui/Select.svelte';
	import Switch from './ui/Switch.svelte';

	let { channelId, members, onChanged = () => {} }: { channelId: string; members: SponsorMember[]; onChanged?: () => void } = $props();
	const uid = $props.id();
	const SERVER = 'server';

	let entries = $state.raw<SponsorEntry[] | null>(null);
	let view = $state<'loading' | 'ready' | 'unreadable' | 'error'>('loading');
	let saving = $state(false);
	let note = $state<{ text: string; error: boolean } | null>(null);
	/** The bot whose mark is about to be removed, or that everything starts again. */
	let asking = $state<number | 'reset' | null>(null);
	/** Re-mounts the controls, so that they always show what the server says. */
	let shown = $state(0);
	let epoch = 0;

	const me = $derived($currentUser?.dbUserId ?? null);
	const isOwner = $derived($currentUser?.highestRole === 'owner');
	const isGuest = $derived($currentUser?.isRegistered === false);
	const rows = $derived(sponsorRows(entries, members, channelId, me, isOwner));
	const people = $derived(members.filter((member) => !member.isBot));

	const optionsFor = (row: SponsorRow) => [
		{ value: SERVER, label: $_('pai.sponsor_server') },
		...people.map((person) => ({ value: String(person.id), label: person.name })),
		// Marked with somebody who is not in this Project.
		...(row.sponsor && !people.some((person) => person.id === row.sponsor?.id) ? [{ value: String(row.sponsor.id), label: row.sponsor.name }] : [])
	];

	const place = (): Place => ({ server: getServerUrl(), token: getAuthToken() ?? '' });

	async function load(): Promise<void> {
		const ticket = ++epoch;
		try {
			const found = await loadSponsors(place());
			if (ticket !== epoch) return;
			entries = found;
			view = 'ready';
		} catch (error) {
			if (ticket !== epoch) return;
			entries = null;
			// An older server has no such page, and a guest is told nothing: nothing to show then.
			const status = error instanceof SponsorError ? error.status : 0;
			view = status === 503 ? 'unreadable' : status === 403 || status === 404 || status === 405 ? 'ready' : 'error';
		}
		shown += 1;
	}
	function clear(): void { epoch += 1; entries = null; view = 'loading'; saving = false; note = null; asking = null; }
	$effect(() => { void channelId; void me; void isOwner; untrack(() => { clear(); if (me !== null && !isGuest) void load(); }); });
	onMount(() => { const stop = onAuthSessionCleared(clear); return () => { stop(); epoch += 1; }; });

	async function save(change: (at: Place) => Promise<unknown>): Promise<void> {
		if (saving) return;
		const room = channelId;
		saving = true; note = null; asking = null;
		let result = { text: $_('pai.sponsor_saved'), error: false };
		try {
			await ensureFreshAccessToken(getServerUrl());
			await change(place());
		} catch (error) {
			result = { text: (error instanceof SponsorError && error.message) || $_('pai.sponsor_failed'), error: true };
		}
		if (room !== channelId) return;
		await load();
		if (room !== channelId) return;
		saving = false;
		note = result;
		onChanged();
	}
	function pick(row: SponsorRow, value: string): void {
		if (value === (row.sponsor ? String(row.sponsor.id) : SERVER)) return;
		if (value === SERVER) { asking = row.bot.id; note = null; return; }
		void save((at) => setSponsor(at, row.bot.id, Number(value)));
	}
	function cancel(): void { asking = null; shown += 1; }
</script>

{#if !isGuest && (view === 'unreadable' || rows.length || (isOwner && view !== 'ready'))}
	<section class="sponsors" aria-labelledby="{uid}-title" aria-busy={view === 'loading' || saving}>
		<h3 id="{uid}-title">{$_('pai.sponsor_title')}</h3>
		{#if view === 'loading'}<p role="status">{$_('pai.sponsor_loading')}</p>
		{:else if view === 'error'}<p class="error" role="alert">{$_('pai.sponsor_load_failed')} <button type="button" class="w-btn w-btn--quiet" onclick={() => void load()}>{$_('pai.sponsor_retry')}</button></p>
		{:else if view === 'unreadable'}
			<p class="error" role="alert">{$_(isOwner ? 'pai.sponsor_unreadable' : 'pai.sponsor_unreadable_member')}</p>
			{#if isOwner}
				{#if asking === 'reset'}
					<p>{$_('pai.sponsor_reset_question')}</p>
					<div class="choices">
						<button type="button" class="w-btn w-btn--primary" disabled={saving} onclick={() => void save(resetSponsors)}>{$_('pai.sponsor_reset')}</button>
						<button type="button" class="w-btn" disabled={saving} onclick={cancel}>{$_('common.cancel')}</button>
					</div>
				{:else}<div class="choices"><button type="button" class="w-btn" disabled={saving} onclick={() => { asking = 'reset'; note = null; }}>{$_('pai.sponsor_repair')}</button></div>{/if}
			{/if}
		{:else}
			<p>{$_(isOwner ? 'pai.sponsor_hint_owner' : 'pai.sponsor_hint_member')}</p>
			<ul>
				{#each rows as row (row.bot.id)}
					<li>
						<strong id="{uid}-{row.bot.id}">{row.bot.name}</strong>
						{#if row.canPickSponsor}
							<div class="control">
								<span id="{uid}-{row.bot.id}-by">{$_('pai.sponsor_label')}</span>
								{#key shown}<Select ariaLabel={$_('pai.sponsor_label_of', { values: { bot: row.bot.name } })} options={optionsFor(row)} value={row.sponsor ? String(row.sponsor.id) : SERVER} disabled={saving} onchange={(value) => pick(row, value)} />{/key}
							</div>
							{#if asking === row.bot.id && row.sponsor}
								<div class="question">
									<p>{$_('pai.sponsor_clear_question', { values: { name: row.sponsor.name } })}</p>
									<div class="choices">
										<button type="button" class="w-btn w-btn--danger" disabled={saving} onclick={() => void save((at) => setSponsor(at, row.bot.id, null))}>{$_('pai.sponsor_clear')}</button>
										<button type="button" class="w-btn" disabled={saving} onclick={cancel}>{$_('common.cancel')}</button>
									</div>
								</div>
							{:else if row.sponsor && !row.canShare}
								<div class="control">
									<span>{$_(row.shared ? 'pai.sponsor_shared' : 'pai.sponsor_not_shared', { values: { name: row.sponsor.name } })}</span>
									{#if row.shared}<button type="button" class="w-btn" disabled={saving} onclick={() => void save((at) => setShared(at, row.bot.id, channelId, false))}>{$_('pai.sponsor_withdraw')}</button>{/if}
								</div>
							{/if}
						{/if}
						{#if row.canShare}
							<div class="control">
								<span id="{uid}-{row.bot.id}-share">{$_('pai.sponsor_share')}</span>
								{#key shown}<Switch labelledby="{uid}-{row.bot.id} {uid}-{row.bot.id}-share" describedby="{uid}-{row.bot.id}-hint" checked={row.shared} disabled={saving} onchange={(on) => void save((at) => setShared(at, row.bot.id, channelId, on))} />{/key}
							</div>
							<p id="{uid}-{row.bot.id}-hint">{$_('pai.sponsor_share_hint')}</p>
						{/if}
					</li>
				{:else}<li><p>{$_('pai.sponsor_none')}</p></li>{/each}
			</ul>
			<p>{$_('pai.sponsor_scope')}</p>
		{/if}
		{#if saving}<p role="status">{$_('pai.sponsor_saving')}</p>
		{:else if note}<p class:error={note.error} role={note.error ? 'alert' : 'status'}>{note.text}</p>{/if}
	</section>
{/if}

<style>
	.sponsors { display: grid; gap: .75rem; margin: 1rem 0 0; padding: 1rem; border: 1px solid var(--w-line); border-radius: calc(14px * var(--w-rs, 1)); background: var(--w-raise); color: var(--w-text); font-size: .85rem; }
	h3 { margin: 0; font-size: 1rem; }
	p { margin: 0; line-height: 1.55; color: var(--w-mute); overflow-wrap: anywhere; }
	ul { display: grid; gap: .75rem; margin: 0; padding: 0; list-style: none; }
	li { display: grid; gap: .5rem; min-width: 0; padding: .75rem; border-radius: calc(10px * var(--w-rs, 1)); background: var(--w-bg2); }
	li > strong { overflow-wrap: anywhere; }
	.control { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .5rem 1rem; min-width: 0; }
	.question { display: grid; gap: .5rem; }
	.choices { display: flex; flex-wrap: wrap; gap: .5rem; }
	.error { color: var(--w-danger); }
	@media (max-width: 640px) { .choices > button { flex: 1 1 auto; min-height: 44px; } }
</style>
