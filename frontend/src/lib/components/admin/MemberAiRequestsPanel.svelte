<script lang="ts">
	/**
	 * Server Center › AI: the owner answers members who ask for an AI of their own, and pauses or
	 * retires the AIs they said yes to. What the list says and what an answer means is decided in
	 * ownerAiRequests.ts; the server decides the rest. Only the owner sees this: it refuses admins.
	 */
	import { onDestroy, onMount, tick, untrack } from 'svelte';
	import { _, currentLocale } from '$lib/i18n';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { requestStepupToken } from '$lib/api/stepup';
	import { authSessionGeneration, getAuthToken, onAuthSessionCleared } from '$lib/authSession';
	import { botRoomsRequest } from '$lib/botRoomsLink';
	import { confirmAction, promptPassword } from '$lib/confirm';
	import { asksPassword, decideOwnerAi, groupRequests, loadOwnerAiRequests, ownerAiRow, type OwnerAiAction, type OwnerAiList, type OwnerAiRow } from '$lib/ownerAiRequests';
	import { activeServerUrl } from '$lib/serverUrl';
	import { currentUser } from '$lib/socket';

	const uid = $props.id();
	let list = $state.raw<OwnerAiList | null>(null);
	/** The AIs of the last list that could be read, to pause or retire while the file is damaged. */
	let known = $state.raw<OwnerAiRow[]>([]);
	let reading = $state(false);
	let saving = $state(false);
	let note = $state<{ text: string; error: boolean } | null>(null);
	let news = $state<HTMLElement | null>(null);
	/** What the owner is typing for each request, in case they deny it. */
	let reasons = $state<Record<string, string>>({});
	let epoch = 0;

	const isOwner = $derived($currentUser?.highestRole === 'owner');
	const me = $derived($currentUser?.dbUserId ?? null);
	/** Changes only with the server, the account or its rank, not with every profile update. */
	const realm = $derived(JSON.stringify([$activeServerUrl, me, isOwner]));
	const groups = $derived(list?.view === 'ready' ? groupRequests(list.requests.map((request) => ownerAiRow(request, me))) : null);

	const member = (row: OwnerAiRow) => row.memberUserId === me ? $_('member_ai.you') : row.shownMember ?? $_('member_ai.gone', { values: { id: row.memberUserId } });
	const date = (row: OwnerAiRow) => new Date(row.createdAt / 1000).toLocaleDateString($currentLocale || undefined, { dateStyle: 'medium' });
	const count = (row: OwnerAiRow) => row.keptByMember ? $_(row.memberUserId === me ? 'member_ai.nth_you' : 'member_ai.nth', { values: { count: row.keptByMember, next: row.keptByMember + 1 } }) : $_(row.memberUserId === me ? 'member_ai.first_you' : 'member_ai.first');
	const asked = (row: OwnerAiRow) => row.memberUserId === me ? $_('member_ai.asked_you', { values: { date: date(row) } }) : $_('member_ai.asked', { values: { name: member(row), date: date(row) } });
	const keptBy = (row: OwnerAiRow) => row.memberUserId === me ? $_('member_ai.kept_by_you') : $_('member_ai.kept_by', { values: { name: member(row) } });
	const say = (key: string, row: OwnerAiRow) => $_(`member_ai.${key}`, { values: { ai: row.shownName, member: member(row) } });
	function pauseState(row: OwnerAiRow): string {
		if (row.switchedOff) return 'state_off';
		if (!row.memberInGoodStanding) return 'state_stopped';
		if (row.paused) return row.pausedByOther ? 'state_both' : 'state_you';
		return row.pausedByOther ? 'state_keeper' : 'state_on';
	}

	/** The server, account and visit this work belongs to, taken before anything is awaited. */
	function scope() {
		const server = $activeServerUrl, before = realm, generation = authSessionGeneration(server);
		return { server, here: () => before === realm && generation === authSessionGeneration(server) };
	}

	async function load(): Promise<void> {
		if (!isOwner) return;
		const ticket = ++epoch, work = scope();
		reading = true;
		await ensureFreshAccessToken(work.server).catch(() => undefined);
		const token = getAuthToken(work.server);
		const found: OwnerAiList = token ? await loadOwnerAiRequests({ server: work.server, token }) : { view: 'error' };
		if (ticket !== epoch || !work.here()) return;
		list = found;
		reading = false;
		if (found.view === 'ready') known = groupRequests(found.requests.map((request) => ownerAiRow(request, me))).kept;
		else if (found.view !== 'unreadable') known = [];
	}
	function clear(): void { epoch += 1; list = null; known = []; reading = false; saving = false; note = null; reasons = {}; }
	/** The button keeps the focus, and the answer is also said when nothing changed. */
	async function checkAgain(): Promise<void> {
		if (reading || saving) return;
		note = null;
		await load();
		if (list?.view === 'ready') note = { text: $_('member_ai.checked'), error: false };
	}
	$effect(() => { realm; untrack(() => { clear(); void load(); }); });
	onMount(() => onAuthSessionCleared(clear));
	onDestroy(clear);

	const askPassword = (action: OwnerAiAction, row: OwnerAiRow, problem: string) => promptPassword({
		title: say(`${action.kind}_title`, row),
		body: [problem, action.kind === 'approve'
			? $_(row.memberUserId === me ? 'member_ai.approve_body_you' : 'member_ai.approve_body', { values: { count: count(row), member: member(row) } })
			: $_(row.pausedByOther ? 'member_ai.resume_body_other' : 'member_ai.resume_body')].filter(Boolean).join(' '),
		label: $_('member_ai.password'), confirm: $_(`member_ai.${action.kind}_confirm`), cancel: $_('common.cancel')
	});

	async function decide(action: OwnerAiAction, row: OwnerAiRow): Promise<void> {
		if (saving || !isOwner) return;
		const work = scope();
		note = null;
		if (action.kind === 'deny' || action.kind === 'retire') {
			const agreed = await confirmAction({
				title: say(`${action.kind}_title`, row), body: $_(`member_ai.${action.kind}_body`),
				confirm: $_(`member_ai.${action.kind}_confirm`), cancel: $_('common.cancel'), danger: true
			});
			if (!agreed || !work.here()) return;
		}
		let problem = '';
		for (;;) {
			let password: string | null = null;
			if (asksPassword(action.kind)) {
				password = await askPassword(action, row, problem);
				if (!password || !work.here()) return;
			}
			saving = true;
			await ensureFreshAccessToken(work.server).catch(() => undefined);
			const token = getAuthToken(work.server);
			if (!work.here()) return;
			const answer = token
				? await decideOwnerAi({ server: work.server, token }, action, password, { stepup: requestStepupToken })
				: { outcome: 'failed' as const, key: 'member_ai.not_sent', reason: undefined };
			password = null;
			if (!work.here()) return;
			if (answer.outcome === 'password') {
				saving = false;
				problem = answer.reason ?? $_(answer.key);
				continue;
			}
			const text = answer.outcome === 'done'
				? say(answer.note ? `${action.kind}_unsaved` : `done_${action.kind}`, row)
				: $_(answer.key, { values: { reason: answer.reason ?? '' } });
			// What the list says next is the server's word, also after a "no".
			await load();
			if (!work.here()) return;
			saving = false;
			note = { text, error: answer.outcome !== 'done' };
			break;
		}
		await tick();
		// The button that was pressed may be gone: keep the focus where the news is.
		news?.focus();
	}
</script>

{#snippet marks(row: OwnerAiRow)}
	{#if row.marks.hidden || row.marks.mixed || row.marks.unusual.length}
		<div class="marks">
			{#if row.marks.hidden}<p>{$_('member_ai.marks_hidden')}</p>{/if}
			{#if row.marks.mixed}<p>{$_('member_ai.marks_mixed')}</p>{/if}
			{#if row.marks.unusual.length}<p>{$_('member_ai.marks_unusual', { values: { letters: row.marks.unusual.join(', ') } })}</p>{/if}
		</div>
	{/if}
{/snippet}

{#if isOwner}
	<section class="member-ais" aria-labelledby="{uid}-title" aria-busy={reading || saving}>
		<h3 id="{uid}-title">{$_('member_ai.title')}</h3>
		<p>{$_('member_ai.hint')}</p>

		<div class="news" tabindex="-1" bind:this={news}>
			{#if saving}<p role="status">{$_('member_ai.working')}</p>
			{:else if note}<p class:is-error={note.error} role={note.error ? 'alert' : 'status'}>{note.text}</p>{/if}
		</div>

		{#if !list}
			<p role="status">{$_('member_ai.loading')}</p>
		{:else if list.view !== 'ready'}
			<p class:is-error={list.view !== 'old'} role={list.view === 'old' ? 'note' : 'alert'}>{$_(list.view === 'error' ? 'member_ai.load_failed' : `member_ai.${list.view}`)}</p>
			{#if list.view === 'unreadable' && known.length}
				<p id="{uid}-known">{$_('member_ai.known')}</p>
				<ul aria-labelledby="{uid}-known">
					{#each known as row (row.requestId)}
						{@const bot = row.botUserId as number}
						<li>
							<strong><bdi>{row.shownName}</bdi></strong>
							<p>{keptBy(row)}</p>
							<div class="choices">
								<button type="button" class="w-btn" aria-label={say('pause_name', row)} disabled={saving} onclick={() => void decide({ kind: 'pause', botUserId: bot }, row)}>{$_('member_ai.pause')}</button>
								<button type="button" class="w-btn w-btn--danger" aria-label={say('retire_name', row)} disabled={saving} onclick={() => void decide({ kind: 'retire', botUserId: bot }, row)}>{$_('member_ai.retire')}</button>
							</div>
						</li>
					{/each}
				</ul>
			{/if}
		{:else if groups}
			<h4 id="{uid}-open">{$_('member_ai.open_title')}</h4>
			{#if groups.open.length}
				<ul aria-labelledby="{uid}-open">
					{#each groups.open as row (row.requestId)}
						<li>
							<strong><bdi>{row.shownName}</bdi></strong>
							{@render marks(row)}
							<p>{asked(row)}</p>
							{#if row.shownNote}<p class="note"><bdi>{$_('member_ai.note', { values: { note: row.shownNote } })}</bdi></p>{/if}
							<p>{row.memberInGoodStanding ? count(row) : $_('member_ai.not_standing')}</p>
							<label class="reason">{$_('member_ai.reason')}<input class="w-field" bind:value={reasons[row.requestId]} maxlength="280" autocomplete="off" disabled={saving} /></label>
							<div class="choices">
								{#if row.memberInGoodStanding}<button type="button" class="w-btn w-btn--primary" aria-label={say('approve_name', row)} disabled={saving} onclick={() => void decide({ kind: 'approve', requestId: row.requestId }, row)}>{$_('member_ai.approve')}</button>{/if}
								<button type="button" class="w-btn" aria-label={say('deny_name', row)} disabled={saving} onclick={() => void decide({ kind: 'deny', requestId: row.requestId, reason: reasons[row.requestId] }, row)}>{$_('member_ai.deny')}</button>
							</div>
						</li>
					{/each}
				</ul>
			{:else}<p>{$_('member_ai.none_open')}</p>{/if}

			<h4 id="{uid}-kept">{$_('member_ai.kept_title')}</h4>
			{#if groups.kept.length}
				<ul aria-labelledby="{uid}-kept">
					{#each groups.kept as row (row.requestId)}
						{@const bot = row.botUserId as number}
						<li>
							<strong><bdi>{row.shownName}</bdi></strong>
							{@render marks(row)}
							<p>{keptBy(row)} · <span class:is-paused={pauseState(row) !== 'state_on'}>{$_(`member_ai.${pauseState(row)}`)}</span></p>
							<div class="choices">
								{#if !row.switchedOff}
								<button type="button" class="w-btn" aria-label={say(row.paused ? 'resume_name' : 'pause_name', row)} disabled={saving} onclick={() => void decide({ kind: row.paused ? 'resume' : 'pause', botUserId: bot }, row)}>{$_(row.paused ? 'member_ai.resume' : 'member_ai.pause')}</button>
								<button type="button" class="w-btn" aria-label={say('rooms_name', row)} disabled={saving} onclick={() => botRoomsRequest.set({ id: bot, name: row.username })}>{$_('member_ai.rooms')}</button>
								{/if}
								<button type="button" class="w-btn w-btn--danger" aria-label={say('retire_name', row)} disabled={saving} onclick={() => void decide({ kind: 'retire', botUserId: bot }, row)}>{$_('member_ai.retire')}</button>
							</div>
						</li>
					{/each}
				</ul>
			{:else}<p>{$_('member_ai.none_kept')}</p>{/if}

			{#if groups.over.length}
				<details>
					<summary>{$_('member_ai.over_title', { values: { count: groups.over.length } })}</summary>
					<ul>
						{#each groups.over as row (row.requestId)}
							<li><strong><bdi>{row.shownName}</bdi></strong><p>{$_(`member_ai.${row.status}`)} · {asked(row)}</p></li>
						{/each}
					</ul>
				</details>
			{/if}
		{/if}
		{#if list && list.view !== 'old'}<div class="choices"><button type="button" class="w-btn w-btn--quiet" aria-disabled={reading || saving} onclick={() => void checkAgain()}>{$_('member_ai.retry')}</button></div>{/if}
	</section>
{/if}

<style>
	.member-ais { display: grid; gap: 12px; padding: 24px 0; border-top: var(--w-bw, 1px) solid var(--w-line); font: 400 calc(13.5px * var(--w-fs, 1))/1.5 var(--w-sans); color: var(--w-text); }
	h3 { margin: 0; font: 600 calc(16px * var(--w-fs, 1))/1.4 var(--w-sans); color: var(--w-text); }
	h4 { margin: 8px 0 0; font: 600 calc(13.5px * var(--w-fs, 1))/1.4 var(--w-sans); color: var(--w-text); }
	p { margin: 0; color: var(--w-mute); overflow-wrap: anywhere; }
	ul { display: grid; margin: 0; padding: 0; list-style: none; }
	li { display: grid; gap: 6px; min-width: 0; padding: 14px 0; border-top: var(--w-bw, 1px) solid var(--w-line); }
	strong { overflow-wrap: anywhere; font: 600 calc(14.5px * var(--w-fs, 1))/1.4 var(--w-sans); }
	.note { white-space: pre-line; }
	.reason { display: grid; gap: 4px; max-width: 30rem; }
	.reason .w-field { width: 100%; box-sizing: border-box; }
	.marks { padding: 8px 12px; border-inline-start: 3px solid var(--w-warn); }
	.marks p { color: var(--w-text); }
	.choices { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 4px; }
	.news { outline: none; }
	.news:not(:has(p)) { display: none; }
	.is-error { color: var(--w-danger); }
	.is-paused { color: var(--w-text); }
	summary { width: fit-content; cursor: pointer; color: var(--w-mute); border-radius: calc(6px * var(--w-rs, 1)); }
	summary:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	@media (max-width: 640px) {
		.member-ais { padding: 20px 0; }
		.choices > button { flex: 1 1 auto; min-height: 44px; }
	}
</style>
