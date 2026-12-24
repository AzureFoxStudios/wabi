<script lang="ts">
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { _ } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import { onMount } from 'svelte';
	import { currentUser, serverMembers } from '$lib/socket';
	import { activeServerUrl } from '$lib/serverUrl';
	import {
		FieldApiError,
		acknowledgeFieldCheckin,
		consentToFieldSession,
		createFieldSession,
		endFieldSession,
		getFieldSession,
		leaveFieldSession,
		listFieldSessions,
		revokeFieldParticipant,
		sendFieldCheckin,
		type FieldCheckinReceipt,
		type FieldInvitation,
		type FieldParticipant,
		type FieldSession
	} from '$lib/api/field';
	import { fieldAge, hasPartialManualPin, markerPosition, openHelp, parseManualPin } from './fieldPilotHelpers';

	const POLL_MS = 5_000;
	let sessions: FieldSession[] = $state([]);
	let invitations: FieldInvitation[] = $state([]);
	let selectedId: string | null = $state(null);
	let session: FieldSession | null = $state(null);
	let loaded = $state(false);
	let busy = $state(false);
	let loadError = $state('');
	let actionError = $state('');
	let notice = $state('');
	let now = $state(Date.now());
	let title = $state('');
	let durationMinutes = $state(60);
	let invitedIds: number[] = $state([]);
	// Kept as typed text: `bind:value` on a number input hands back a number, and '' matters here.
	let xPercent = $state('');
	let yPercent = $state('');
	let lastReceipt: FieldCheckinReceipt | null = $state(null);
	let confirmEnd = $state(false);
	let confirmRemoveId: number | null = $state(null);

	let mounted = false;
	let epoch = 0;
	let ownerScope = '';
	let pollTimer: ReturnType<typeof setTimeout> | null = null;
	let ageTimer: ReturnType<typeof setInterval> | null = null;
	let pollAbort: AbortController | null = null;
	let mutationAbort: AbortController | null = null;
	let retryNonce: string | null = null;
	let retryIntent = '';

	const myId = $derived(typeof $currentUser?.dbUserId === 'number' ? $currentUser.dbUserId : null);
	const canCreate = $derived($currentUser?.highestRole === 'owner' || $currentUser?.highestRole === 'admin');
	const directory = $derived(
		$serverMembers
			.filter((person) => typeof person.dbUserId === 'number' && person.dbUserId !== myId && !person.isBot && person.isRegistered !== false)
			.sort((a, b) => (a.handle || a.username).localeCompare(b.handle || b.username))
	);
	const ownParticipant = $derived(session?.participants.find((person) => person.userId === myId) || null);
	const participants = $derived(
		[...(session?.participants || [])].sort((a, b) => {
			const urgent = Number(openHelp(b) !== null) - Number(openHelp(a) !== null);
			return urgent || a.userId - b.userId;
		})
	);
	const positioned = $derived(participants.filter((person) => markerPosition(person) !== null));
	const draft = $derived(parseManualPin(xPercent, yPercent));
	const durations = $derived([
		{ value: '30', label: $_('field.30_min') },
		{ value: '60', label: $_('pc.ret_1h_label') },
		{ value: '120', label: $_('field.2_hours') }
	]);
	const mapImage = $derived(
		session?.mapImageUrl && /^\/uploads\/[a-zA-Z0-9._/-]+$/.test(session.mapImageUrl)
			? `${$activeServerUrl}${session.mapImageUrl}`
			: null
	);

	function personLabel(userId: number): string {
		if (userId === myId) return $_('admin.you');
		const person = $serverMembers.find((item) => item.dbUserId === userId);
		return person?.handle || person?.username || $_('field.member_n', { values: { id: userId } });
	}

	function timestamp(value: number): string {
		return Number.isFinite(value) && value > 0 ? new Date(value).toLocaleString() : $_('field.unknown_time');
	}

	function statusText(person: FieldParticipant): string {
		if (!person.consented) return $_('field.awaiting_consent');
		if (openHelp(person)) return $_('field.needs_help');
		if (!person.lastCheckin) return $_('field.no_checkin');
		return person.lastCheckin.status === 'help' ? $_('field.needs_help') : $_('field.okay_status');
	}

	function isAbort(error: unknown): boolean {
		return error instanceof Error && error.name === 'AbortError';
	}

	function errorText(error: unknown): string {
		return error instanceof Error ? error.message : $_('field.request_failed');
	}

	function stopPolling(): void {
		epoch += 1;
		if (pollTimer) clearTimeout(pollTimer);
		pollTimer = null;
		pollAbort?.abort();
		pollAbort = null;
	}

	function retireExpiredSession(): void {
		if (sessions.some((item) => item.expiresAt <= Date.now())) sessions = sessions.filter((item) => item.expiresAt > Date.now());
		if (invitations.some((item) => item.expiresAt <= Date.now())) invitations = invitations.filter((item) => item.expiresAt > Date.now());
		if (!session || session.expiresAt > Date.now()) return;
		selectedId = null;
		session = null;
		lastReceipt = null;
		xPercent = '';
		yPercent = '';
		retryIntent = '';
		retryNonce = null;
		notice = $_('field.session_expired');
		if (mounted && !busy) startPolling();
	}

	function updateClock(): void {
		now = Date.now();
		retireExpiredSession();
	}

	async function pollOnce(runEpoch: number): Promise<void> {
		const controller = new AbortController();
		pollAbort = controller;
		try {
			const result = await listFieldSessions(controller.signal);
			if (!mounted || epoch !== runEpoch) return;
			sessions = result.sessions;
			invitations = result.invitations;
			loaded = true;
			updateClock();
			const id = selectedId;
			if (id) {
				if (!result.sessions.some((item) => item.id === id)) {
					selectedId = null;
					session = null;
					lastReceipt = null;
					notice = $_('field.session_ended');
				} else {
					try {
						const detail = await getFieldSession(id, controller.signal);
						if (!mounted || epoch !== runEpoch || selectedId !== id) return;
						session = detail.session;
					} catch (error) {
						if (error instanceof FieldApiError && (error.status === 403 || error.status === 404)) {
							selectedId = null;
							session = null;
							lastReceipt = null;
							notice = $_('field.session_ended');
						} else throw error;
					}
				}
			}
			loadError = '';
		} catch (error) {
			if (mounted && epoch === runEpoch && !isAbort(error)) {
				loaded = true;
				loadError = $_('field.stale_error', { values: { error: errorText(error) } });
			}
		} finally {
			if (pollAbort === controller) pollAbort = null;
			if (mounted && epoch === runEpoch && !busy) pollTimer = setTimeout(() => void pollOnce(runEpoch), POLL_MS);
		}
	}

	function startPolling(): void {
		stopPolling();
		if (mounted && !busy) void pollOnce(epoch);
	}

	function resetForScope(scope: string): void {
		ownerScope = scope;
		stopPolling();
		mutationAbort?.abort();
		mutationAbort = null;
		busy = false;
		sessions = [];
		invitations = [];
		selectedId = null;
		session = null;
		loaded = false;
		loadError = '';
		actionError = '';
		notice = '';
		lastReceipt = null;
		xPercent = '';
		yPercent = '';
		retryNonce = null;
		retryIntent = '';
		startPolling();
	}

	$effect(() => {
		const scope = `${$activeServerUrl}|${myId ?? 'signed-out'}`;
		if (mounted && scope !== ownerScope) resetForScope(scope);
	});

	onMount(() => {
		mounted = true;
		ownerScope = `${$activeServerUrl}|${myId ?? 'signed-out'}`;
		startPolling();
		ageTimer = setInterval(updateClock, 30_000);
		document.addEventListener('visibilitychange', updateClock);
		window.addEventListener('focus', updateClock);
		return () => {
			mounted = false;
			stopPolling();
			mutationAbort?.abort();
			if (ageTimer) clearInterval(ageTimer);
			document.removeEventListener('visibilitychange', updateClock);
			window.removeEventListener('focus', updateClock);
		};
	});

	function selectSession(id: string | null): void {
		if (busy) return;
		selectedId = id;
		session = null;
		lastReceipt = null;
		actionError = '';
		notice = '';
		xPercent = '';
		yPercent = '';
		confirmEnd = false;
		confirmRemoveId = null;
		retryNonce = null;
		retryIntent = '';
		startPolling();
	}

	async function perform<T>(
		request: (signal: AbortSignal) => Promise<T>,
		apply: (result: T) => void
	): Promise<void> {
		if (busy || !mounted) return;
		stopPolling();
		const runEpoch = epoch;
		const controller = new AbortController();
		mutationAbort = controller;
		busy = true;
		actionError = '';
		try {
			const result = await request(controller.signal);
			if (mounted && epoch === runEpoch) apply(result);
		} catch (error) {
			if (!mounted || epoch !== runEpoch || isAbort(error)) return;
			if (error instanceof FieldApiError && (error.status === 403 || error.status === 404)) {
				selectedId = null;
				session = null;
				lastReceipt = null;
				notice = $_('field.session_ended');
			} else {
				actionError = errorText(error);
			}
		} finally {
			if (mutationAbort === controller) mutationAbort = null;
			if (mounted && epoch === runEpoch) {
				busy = false;
				startPolling();
			}
		}
	}

	function toggleInvite(userId: number): void {
		invitedIds = invitedIds.includes(userId)
			? invitedIds.filter((id) => id !== userId)
			: [...invitedIds, userId];
	}

	function createSession(): void {
		if (!canCreate) { actionError = $_('field.only_leader'); return; }
		const cleanTitle = title.trim();
		if (!cleanTitle) { actionError = $_('field.name_trial'); return; }
		if (invitedIds.length === 0) { actionError = $_('field.select_invite'); return; }
		void perform(
			(signal) => createFieldSession({ title: cleanTitle, participantIds: invitedIds, durationMinutes }, signal),
			(result) => {
				session = result.session;
				selectedId = result.session.id;
				loaded = true;
				title = '';
				invitedIds = [];
				notice = $_('field.created');
			}
		);
	}

	function consent(id: string): void {
		void perform((signal) => consentToFieldSession(id, signal), (result) => {
			selectedId = result.session.id;
			session = result.session;
			notice = $_('field.joined');
		});
	}

	function chooseMapPoint(event: MouseEvent): void {
		const target = event.currentTarget;
		if (!(target instanceof HTMLElement)) return;
		const bounds = target.getBoundingClientRect();
		if (bounds.width <= 0 || bounds.height <= 0) return;
		xPercent = (Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)) * 100).toFixed(1);
		yPercent = (Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height)) * 100).toFixed(1);
	}

	function nonce(): string {
		const bytes = new Uint8Array(16);
		if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
		else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
		return Array.from(bytes, (part) => part.toString(16).padStart(2, '0')).join('');
	}

	function checkin(status: 'okay' | 'help'): void {
		if (!session || !ownParticipant?.consented) return;
		if (session.expiresAt <= Date.now()) { retireExpiredSession(); return; }
		if (hasPartialManualPin(xPercent, yPercent)) {
			actionError = $_('field.set_both');
			return;
		}
		const point = parseManualPin(xPercent, yPercent);
		if ((xPercent.trim() || yPercent.trim()) && !point) {
			actionError = $_('field.xy_range');
			return;
		}
		const id = session.id;
		const intent = `${id}:${status}:${point?.x ?? 'none'}:${point?.y ?? 'none'}`;
		if (retryIntent !== intent || !retryNonce) {
			retryIntent = intent;
			retryNonce = nonce();
		}
		const input = { nonce: retryNonce, status, ...(point || {}) };
		void perform((signal) => sendFieldCheckin(id, input, signal), (result) => {
			session = result.session;
			lastReceipt = result.receipt;
			now = Date.now();
			notice = result.receipt.duplicate
				? $_('field.duplicate_received')
				: $_('field.received');
			retryIntent = '';
			retryNonce = null;
		});
	}

	function acknowledge(checkinId: string): void {
		if (!session?.isLeader) return;
		const id = session.id;
		void perform((signal) => acknowledgeFieldCheckin(id, checkinId, signal), (result) => {
			session = result.session;
			notice = $_('field.ack_recorded');
		});
	}

	function leave(): void {
		if (!session || session.isLeader) return;
		const id = session.id;
		void perform((signal) => leaveFieldSession(id, signal), () => {
			selectedId = null;
			session = null;
			lastReceipt = null;
			notice = $_('field.left');
		});
	}

	function end(): void {
		if (!session?.isLeader) return;
		const id = session.id;
		void perform((signal) => endFieldSession(id, signal), () => {
			selectedId = null;
			session = null;
			lastReceipt = null;
			confirmEnd = false;
			notice = $_('field.ended_all');
		});
	}

	function remove(userId: number): void {
		if (!session?.isLeader || userId === session.leaderUserId) return;
		const id = session.id;
		void perform((signal) => revokeFieldParticipant(id, userId, signal), (result) => {
			session = result.session;
			confirmRemoveId = null;
			notice = $_('field.no_access', { values: { name: personLabel(userId) } });
		});
	}
</script>

<section class="field-pilot" aria-label={$_('map_addon.field_pilot')}>
	<div class="page">
		{#if !(selectedId && session && session.expiresAt > now)}
			<header class="head">
				<div>
					<p class="w-kicker">{$_('field.eyebrow')}</p>
					<h2>{$_('field.title')}</h2>
					<p class="lead">{$_('field.intro')}</p>
				</div>
				<button type="button" class="w-ibtn" aria-label={$_('yt.refresh')} title={$_('yt.refresh')} onclick={() => startPolling()} disabled={busy}><Icon name="refresh" /></button>
			</header>
		{:else}
			<header class="head">
				<div>
					<button type="button" class="back" onclick={() => selectSession(null)} disabled={busy}><Icon name="chevLeft" size={14} />{$_('field.back_sessions')}</button>
					<h3 class="session-title">{session.title}</h3>
					<p class="meta">{$_('field.leader_ends', { values: { leader: personLabel(session.leaderUserId), time: timestamp(session.expiresAt) } })}</p>
				</div>
				<div class="head-actions">
					<button type="button" class="w-ibtn" aria-label={$_('yt.refresh')} title={$_('yt.refresh')} onclick={() => startPolling()} disabled={busy}><Icon name="refresh" /></button>
					{#if !session.isLeader}
						<button type="button" class="w-btn" onclick={leave} disabled={busy}>{$_('field.leave_session')}</button>
					{:else if confirmEnd}
						<span class="ask">{$_('field.end_q')}</span>
						<button type="button" class="w-btn w-btn--quiet" onclick={() => (confirmEnd = false)}>{$_('common.cancel')}</button>
						<button type="button" class="w-btn w-btn--danger" onclick={end} disabled={busy}>{$_('field.confirm_end')}</button>
					{:else}
						<button type="button" class="w-btn" onclick={() => (confirmEnd = true)} disabled={busy}>{$_('field.end_session')}</button>
					{/if}
				</div>
			</header>
		{/if}

		{#if loadError}<Notice title={loadError} onretry={() => startPolling()} />{/if}
		{#if actionError}<Notice title={actionError} ondismiss={() => (actionError = '')} />{/if}
		{#if notice}<Notice tone="info" title={notice} ondismiss={() => (notice = '')} />{/if}

		{#if selectedId && session && session.expiresAt > now}
			<div class="columns">
				<section class="where" aria-label={$_('field.schematic_label')}>
					<div class="schematic" class:drawn={!mapImage}>
						{#if mapImage}<img src={shownUrl(mapImage)} alt="" />{/if}
						<button type="button" class="map-hit" aria-label={$_('field.choose_point')} title={$_('field.tap_set')} onclick={chooseMapPoint} disabled={busy || !ownParticipant?.consented}></button>
						{#each positioned as person (person.userId)}
							{@const point = markerPosition(person)}
							{#if point}
								<span class="mark" class:help={openHelp(person) !== null} style={`left:${point.x * 100}%;top:${point.y * 100}%`} title={$_('field.marker_title', { values: { name: personLabel(person.userId), age: fieldAge(person.lastPosition?.receivedAt, now) } })} aria-hidden="true">{personLabel(person.userId).slice(0, 1).toUpperCase()}</span>
							{/if}
						{/each}
						{#if draft}<span class="draft" style={`left:${draft.x * 100}%;top:${draft.y * 100}%`} aria-hidden="true"></span>{/if}
						{#if positioned.length === 0 && !draft}<span class="blank">{$_('field.no_positions')}</span>{/if}
					</div>
					<p class="caption">{$_('field.caption')}</p>
					{#if ownParticipant?.consented}
						<div class="pin">
							<label class="axis"><span class="w-label">X %</span><input class="w-field w-mono" type="number" min="0" max="100" step="0.1" inputmode="decimal" value={xPercent} oninput={(event) => (xPercent = event.currentTarget.value)} disabled={busy} /></label>
							<label class="axis"><span class="w-label">Y %</span><input class="w-field w-mono" type="number" min="0" max="100" step="0.1" inputmode="decimal" value={yPercent} oninput={(event) => (yPercent = event.currentTarget.value)} disabled={busy} /></label>
							<button type="button" class="w-btn w-btn--quiet" onclick={() => { xPercent = ''; yPercent = ''; }} disabled={busy || (!xPercent.trim() && !yPercent.trim())}>{$_('field.clear_pin')}</button>
						</div>
						<p class="note">{$_('field.pin_hint')}</p>
						{#if draft}<p class="next">{$_('field.pin_ready', { values: { x: xPercent, y: yPercent } })}</p>
						{:else if !xPercent.trim() && !yPercent.trim()}<p class="next">{$_('field.status_only')}</p>{/if}
						<div class="checkin">
							<button type="button" class="w-btn w-btn--lg w-btn--primary" onclick={() => checkin('okay')} disabled={busy}><Icon name="check" />{$_('field.okay_button')}</button>
							<button type="button" class="w-btn w-btn--lg w-btn--danger" onclick={() => checkin('help')} disabled={busy}><Icon name="warn" />{$_('field.help_button')}</button>
						</div>
						{#if lastReceipt}<p class="next">{$_('field.receipt', { values: { time: timestamp(lastReceipt.receivedAt), id: lastReceipt.checkinId.slice(0, 8), retry: lastReceipt.duplicate ? $_('field.duplicate_retry') : '' } })}</p>{/if}
					{:else}
						<p class="note">{$_('field.not_admitted')}</p>
					{/if}
				</section>

				<section aria-label={$_('field.last_reports')}>
					<h4 class="w-kicker rule">{$_('field.last_reports')}<span class="w-count">{participants.length}</span></h4>
					{#if participants.length === 0}<p class="note">{$_('field.no_participants')}</p>{/if}
					{#each participants as person (person.userId)}
						{@const help = openHelp(person)}
						<article class="participant" class:urgent={help !== null}>
							<div class="who">
								<strong>{personLabel(person.userId)}</strong>
								<span class="state"><span class="w-dot {help ? 'w-dot--danger' : person.lastCheckin ? 'w-dot--ok' : 'w-dot--off'}"></span>{statusText(person)}</span>
							</div>
							{#if help}<p class="awaiting">{$_('field.help_received', { values: { age: fieldAge(help.receivedAt, now) } })}</p>{/if}
							{#if person.lastCheckin}
								<p>{$_('field.latest_contact', { values: { status: person.lastCheckin.status === 'help' ? $_('field.help_word') : $_('field.okay_word'), age: fieldAge(person.lastCheckin.receivedAt, now), time: timestamp(person.lastCheckin.receivedAt) } })}</p>
							{:else if person.consented}<p>{$_('field.no_checkin_received')}</p>{/if}
							{#if person.lastPosition}
								<p>{$_('field.position_reported', { values: { age: fieldAge(person.lastPosition.receivedAt, now), x: (person.lastPosition.x * 100).toFixed(1), y: (person.lastPosition.y * 100).toFixed(1) } })}</p>
							{:else}<p>{$_('field.no_position')}</p>{/if}
							{#if person.lastHelpAcknowledgement}<p>{$_('field.help_acknowledged', { values: { id: person.lastHelpAcknowledgement.id.slice(0, 8), name: personLabel(person.lastHelpAcknowledgement.acknowledgedByUserId), age: fieldAge(person.lastHelpAcknowledgement.acknowledgedAt, now) } })}</p>{/if}
							{#if session.isLeader && (help || person.userId !== session.leaderUserId)}
								<div class="row-actions">
									{#if help}<button type="button" class="w-btn w-btn--sm" onclick={() => acknowledge(help.id)} disabled={busy}>{$_('field.acknowledge_help')}</button>{/if}
									{#if person.userId !== session.leaderUserId}
										{#if confirmRemoveId === person.userId}
											<span class="ask">{$_('field.remove_q')}</span>
											<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={() => (confirmRemoveId = null)}>{$_('common.cancel')}</button>
											<button type="button" class="w-btn w-btn--sm w-btn--danger" onclick={() => remove(person.userId)} disabled={busy}>{$_('field.confirm_remove')}</button>
										{:else}<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={() => (confirmRemoveId = person.userId)} disabled={busy}>{$_('field.remove_participant')}</button>{/if}
									{/if}
								</div>
							{/if}
						</article>
					{/each}
					<p class="note">{$_('field.silence_note')}</p>
					<p class="note">{$_('field.boundary_1')} <strong>{$_('field.boundary_manual')}</strong>{$_('field.boundary_2')}</p>
				</section>
			</div>
		{:else if selectedId}
			<div class="waiting"><p class="note">{$_('field.loading_session')}</p><button type="button" class="w-btn" onclick={() => selectSession(null)}>{$_('field.back_to_sessions')}</button></div>
		{:else}
			<div class="columns" class:single={!canCreate}>
				<div class="lists">
					<section>
						<h3 class="w-kicker rule">{$_('field.your_sessions')}{#if sessions.length}<span class="w-count">{sessions.length}</span>{/if}</h3>
						{#if !loaded}<p class="note">{$_('field.loading_sessions')}</p>
						{:else if sessions.length === 0}<p class="note">{$_('field.no_sessions')}</p>{/if}
						{#each sessions as item (item.id)}
							<button type="button" class="session-row" onclick={() => selectSession(item.id)} disabled={busy}>
								<strong>{item.title}</strong>
								<span>{$_('field.session_meta', { values: { time: timestamp(item.expiresAt), count: item.participants.length } })}</span>
								<Icon name="chevRight" size={14} />
							</button>
						{/each}
					</section>
					<section>
						<h3 class="w-kicker rule">{$_('field.invitations')}{#if invitations.length}<span class="w-count">{invitations.length}</span>{/if}</h3>
						{#if loaded && invitations.length === 0}<p class="note">{$_('field.no_invitations')}</p>{/if}
						{#each invitations as invite (invite.id)}
							<div class="invitation">
								<strong>{invite.title}</strong>
								<p class="meta">{$_('field.invite_from', { values: { leader: personLabel(invite.leaderUserId), time: timestamp(invite.expiresAt) } })}</p>
								<p class="note">{$_('field.invite_consent_text')}</p>
								<button type="button" class="w-btn w-btn--primary" onclick={() => consent(invite.id)} disabled={busy}>{$_('field.join_consent')}</button>
							</div>
						{/each}
					</section>
				</div>
				{#if canCreate}
					<form class="create" onsubmit={(event) => { event.preventDefault(); createSession(); }}>
						<h3 class="w-kicker rule">{$_('field.start_trial')}</h3>
						<p class="note">{$_('field.start_trial_desc')}</p>
						<label class="entry"><span class="w-label">{$_('field.session_name')}</span><input class="w-field" type="text" maxlength="80" bind:value={title} placeholder={$_('field.session_name_placeholder')} disabled={busy} /></label>
						<div class="entry">
							<span class="w-label">{$_('field.expires_after')}</span>
							<Segmented label={$_('field.expires_after')} options={durations} value={String(durationMinutes)} disabled={busy} onchange={(value) => (durationMinutes = Number(value))} />
						</div>
						<fieldset disabled={busy}>
							<legend class="w-label">{$_('field.invite_people')}{#if invitedIds.length}<span class="w-count">{invitedIds.length}</span>{/if}</legend>
							{#if directory.length === 0}<p class="note">{$_('field.no_members')}</p>
							{:else}
								<div class="people">
									{#each directory as person (person.dbUserId)}
										<label class="w-choice"><input class="w-check" type="checkbox" checked={invitedIds.includes(person.dbUserId!)} onchange={() => toggleInvite(person.dbUserId!)} /><span>{person.handle || person.username}</span></label>
									{/each}
								</div>
							{/if}
						</fieldset>
						<button type="submit" class="w-btn w-btn--primary go" disabled={busy || !myId}>{$_('field.create_session')}</button>
					</form>
				{/if}
			</div>
		{/if}
	</div>
</section>

<style>
	.field-pilot {
		height: 100%;
		min-height: 0;
		overflow: auto;
		container-type: inline-size;
	}
	.page {
		display: grid;
		gap: 20px;
		max-width: 1040px;
		padding: 24px var(--w-gutter) 48px;
		color: var(--w-text);
	}
	:is(h2, h3, h4, p, fieldset) {
		margin: 0;
	}
	.head {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-start;
		justify-content: space-between;
		gap: 12px 24px;
	}
	.head > :first-child {
		flex: 1 1 280px;
		min-width: 0;
	}
	h2,
	.session-title {
		margin-top: 4px;
		font: var(--w-t-title);
		overflow-wrap: anywhere;
	}
	.lead {
		max-width: 64ch;
		margin-top: 6px;
		color: var(--w-mute);
		font: var(--w-t-ui);
	}
	.meta,
	.caption {
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
	.back {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		min-height: 24px;
		margin-left: -3px;
		padding: 0;
		border: 0;
		background: none;
		color: var(--w-mute);
		font: var(--w-t-label-sm);
		cursor: pointer;
	}
	.back:hover {
		color: var(--w-text);
	}
	.head-actions,
	.row-actions,
	.checkin {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
	}
	.ask {
		color: var(--w-text);
		font: var(--w-t-label);
	}
	.columns {
		display: grid;
		grid-template-columns: minmax(0, 1.25fr) minmax(0, 1fr);
		align-items: start;
		gap: 32px;
	}
	.columns.single {
		grid-template-columns: minmax(0, 640px);
	}
	.lists {
		display: grid;
		gap: 32px;
	}
	.where,
	.create {
		display: grid;
		gap: 12px;
	}
	.rule {
		display: flex;
		align-items: center;
		gap: 8px;
		padding-bottom: 8px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.note {
		max-width: 64ch;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.rule + .note,
	.participant + .note,
	.note + .note {
		margin-top: 12px;
	}
	.create .note {
		margin-top: 0;
	}
	.note strong {
		color: var(--w-text);
	}
	.next {
		padding-left: 12px;
		border-left: 2px solid var(--w-line-strong);
		color: var(--w-text);
		font: var(--w-t-small);
	}

	.schematic {
		position: relative;
		aspect-ratio: 1.4;
		overflow: hidden;
		border: var(--w-bw) solid var(--w-line);
		border-radius: var(--radius-md);
		background: var(--w-sink);
	}
	.schematic.drawn {
		background-image: repeating-linear-gradient(to right, var(--w-line) 0 1px, transparent 1px 10%),
			repeating-linear-gradient(to bottom, var(--w-line) 0 1px, transparent 1px 10%);
	}
	.schematic img {
		position: absolute;
		inset: 0;
		width: 100%;
		height: 100%;
		object-fit: fill;
	}
	.map-hit {
		position: absolute;
		inset: 0;
		z-index: 1;
		padding: 0;
		border: 0;
		border-radius: inherit;
		background: none;
		cursor: crosshair;
	}
	.map-hit:disabled {
		cursor: default;
	}
	.map-hit:focus-visible {
		outline-offset: -4px;
	}
	.mark,
	.draft {
		position: absolute;
		z-index: 2;
		display: grid;
		place-items: center;
		translate: -50% -50%;
		border-radius: 50%;
		pointer-events: none;
	}
	.mark {
		width: 26px;
		height: 26px;
		border: 2px solid var(--w-bg);
		background: var(--w-text);
		color: var(--w-bg);
		font: var(--w-t-label-sm);
	}
	.mark.help {
		background: var(--w-danger);
	}
	.draft {
		width: 18px;
		height: 18px;
		border: 2px solid var(--w-accent);
		background: color-mix(in srgb, var(--w-accent) 24%, transparent);
	}
	.blank {
		position: absolute;
		inset: 0;
		display: grid;
		place-items: center;
		padding: 16px;
		color: var(--w-mute);
		font: var(--w-t-small);
		text-align: center;
		pointer-events: none;
	}
	.pin {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-end;
		gap: 8px;
	}
	.axis,
	.entry {
		display: grid;
		gap: 6px;
	}
	.axis {
		width: 96px;
	}
	.checkin > * {
		flex: 1 1 140px;
	}

	.participant {
		display: grid;
		gap: 4px;
		padding: 12px 0;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.participant p {
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
	.participant .awaiting {
		color: var(--w-danger);
	}
	.who {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: 12px;
		font: var(--w-t-label);
	}
	.state {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
	.urgent .state {
		color: var(--w-danger);
	}
	.row-actions {
		margin-top: 6px;
	}
	.row-actions > .w-btn--quiet:first-child {
		margin-left: -10px;
	}

	.session-row {
		display: grid;
		grid-template-columns: minmax(0, 1fr) auto;
		align-items: center;
		gap: 2px 12px;
		width: 100%;
		padding: 10px 0;
		border: 0;
		border-bottom: var(--w-bw) solid var(--w-line);
		background: none;
		color: var(--w-text);
		font: var(--w-t-label);
		text-align: left;
		cursor: pointer;
	}
	.session-row strong {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.session-row span {
		grid-row: 2;
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
	.session-row :global(svg) {
		grid-row: 1 / 3;
		grid-column: 2;
		color: var(--w-faint);
	}
	.session-row:hover {
		background: var(--w-raise);
		box-shadow: -8px 0 0 var(--w-raise), 8px 0 0 var(--w-raise);
	}
	.invitation {
		display: grid;
		justify-items: start;
		gap: 6px;
		padding: 12px 0 16px;
		border-bottom: var(--w-bw) solid var(--w-line);
		font: var(--w-t-label);
	}
	.invitation .w-btn {
		margin-top: 6px;
	}
	fieldset {
		min-width: 0;
		padding: 0;
		border: 0;
	}
	legend {
		display: flex;
		gap: 8px;
		padding: 0 0 6px;
	}
	.people {
		display: grid;
		max-height: 216px;
		overflow: auto;
		padding: 4px 10px;
		border: var(--w-bw) solid var(--w-line);
		border-radius: var(--radius-md);
	}
	.go,
	.waiting {
		justify-self: start;
	}
	.waiting {
		display: grid;
		justify-items: start;
		gap: 12px;
	}
	@container (max-width: 720px) {
		.columns {
			grid-template-columns: minmax(0, 1fr);
		}
	}
</style>
