<!--
	The presentation room (design contract §8.8; Present is an integration candidate, PREVIEW).

	Row A (setStageHeader): "Presentation", PREVIEW, the room's state in words ("Presenting",
	"Following the presenter", "Browsing on your own", "Paused", "Presenter disconnected · paused",
	"Ended") and "Slide 2 of 3", then Browse independently / Back to presenter, Questions,
	Fullscreen, End presentation (presenter) and ⋯ (copy link, pass control).

	The stage gives the slide the room: at least 60% of the width, centred on --w-sink, with a
	transport pill under it (‹ 2 / 3 ›; the presenter adds Blank, Pause and the laser pointer).
	The presenter's one 320 column holds Notes | Questions as tabs: notes are "Private notes ·
	this device" with the next slide and the elapsed time; viewers open Questions in the same
	column. The slide is real content for assistive tech (no role=img), and slide changes are
	announced politely. Failures are one notice above the stage that says what still holds.
-->
<script lang="ts">
	import { onMount, onDestroy, untrack } from 'svelte';
	import { captureScope, openWorkspace, request, targets, presentationLink, WorkspaceError, OFFICE_TOOL_VIEW, type AudienceState, type AudienceSlide, type Scope } from './bridge';
	import AudienceSlideView from './AudienceSlide.svelte';
	import { onScreen } from '$lib/onScreen';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import { listedMembers } from '$lib/guestMemberVisibility';
	import Notice from '$lib/components/ui/Notice.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Menu from '$lib/components/ui/Menu.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import Tooltip from '$lib/components/ui/Tooltip.svelte';
	import type { MenuEntry } from '$lib/components/context-menu/ContextMenu.svelte';
	import { clearStageHeader, setStageHeader, type StageHeaderAction, type StageHeaderTag } from '$lib/stageHeader';
	import { serverMembers, currentUser } from '$lib/presenceIdentity';
	import { toast } from '$lib/toast';
	import { _ } from '$lib/i18n';
	import { isMobile } from '$lib/layoutStoreStates';
	import './workspace.css';
	import './slides.css';
	interface Question { id: string; slideId: string; authorUserId: number; authorName: string; body: string; createdAt: number; resolved: boolean; }
	/** `mayAsk`: whether the server takes a question from this person. One from before doesn't say. */
	type State = AudienceState & { artifactId?: string | null; questions?: Question[]; mayAsk?: boolean };
	const HEADER_OWNER = 'presentation-room';
	let scope = $state<Scope | null>(null), sessionId = $state(''), presentationState = $state<State | null>(null), slides = $state<AudienceSlide[]>([]);
	let follow = $state(true), independentId = $state(''), error = $state(''), unreached = $state(false), errorDetail = $state<unknown>(null), busy = $state(false), address = $state('');
	let panel = $state<HTMLDivElement>(), root = $state<HTMLElement>(), slideFrame = $state<HTMLDivElement>();
	let timer: ReturnType<typeof setTimeout> | undefined, beatTimer: ReturnType<typeof setInterval> | undefined, clock: ReturnType<typeof setInterval> | undefined;
	let abort = new AbortController(), disposed = false, loading = false, epoch = 0, previous: unknown, unsubscribe = () => {}, beatBusy = false, lastBeat = 0;
	let pointer = $state<{ x: number; y: number; slideId: string } | null>(null), pointerChanged = false, laser = $state(false);
	let elapsed = $state(0), started = Date.now(), notes = $state<Record<string, string>>({}), notesFor = '';
	let columnOpen = $state(false), columnTab = $state<'notes' | 'questions'>('notes');
	let questionDraft = $state(''), questionSlide = $state('');
	let questionId: string = crypto.randomUUID();
	let draftWrites: Promise<void> = Promise.resolve(), privateError = $state('');
	let moreAnchor = $state<HTMLElement | null>(null), moreOpen = $state(false), jumpAnchor = $state<HTMLElement | null>(null), jumpOpen = $state(false);
	let handoffOpen = $state(false), handoff = $state('');
	let isFullscreen = $state(false);

	const selected = $derived(slides.find((slide) => slide.id === (follow ? presentationState?.slideId : independentId)) || slides[0] || null);
	const selectedIndex = $derived(slides.findIndex((slide) => slide.id === selected?.id));
	const ratio = $derived(Math.max(0.5, Math.min(3, presentationState?.aspect || 16 / 9)));
	const presenter = $derived(Boolean(presentationState?.canControl && !presentationState.ended));
	const nextSlide = $derived(slides[selectedIndex + 1]);
	const displayPointer = $derived(presenter && laser ? pointer : presentationState?.pointer);
	const openQuestions = $derived(presentationState?.questions?.filter((question) => !question.resolved).length || 0);
	/** No AI: the server lets none of them present. */
	const people = $derived(listedMembers($serverMembers).filter((user) => user.dbUserId && !user.isBot && user.dbUserId !== $currentUser?.dbUserId));
	/** Whoever started it, while somebody else has the slides. The server names the deck only to them. */
	const starter = $derived(Boolean(presentationState?.artifactId && !presentationState.canControl && !presentationState.ended));
	/** The presenter always has the column; a viewer opens it for Questions. */
	const column = $derived(presenter || columnOpen);
	const tab = $derived(presenter ? columnTab : 'questions');
	const stateWord = $derived.by(() => {
		const state = presentationState;
		if (!state) return sessionId ? $_('audience_ws.connecting') : '';
		if (state.ended) return $_('audience_ws.ended');
		if (state.controllerLost) return $_(presenter ? 'audience_ws.paused' : 'audience_ws.lost');
		if (state.paused) return $_('audience_ws.paused');
		if (presenter) return $_(follow ? 'audience_ws.presenting' : 'audience_ws.presenting_browsing');
		return $_(follow ? 'audience_ws.following' : 'audience_ws.browsing');
	});
	const place = $derived($_('audience_ws.place', { values: { number: selectedIndex + 1, count: slides.length } }));
	const announcement = $derived(selected ? (follow && presentationState?.blank ? $_('audience_ws.blanked') : selected.title ? `${place}: ${selected.title}` : place) : '');

	function current(own: number, owner: Scope, id: string) { return own === epoch && !disposed && owner.isCurrent() && sessionId === id; }
	/**
	 * `cause` is the sentence people read; what the server or the browser said goes to the console.
	 * `reading`: asking for the state failed. That one goes by itself with the next answer; the others
	 * stay until something works, or until somebody closes them.
	 */
	function fail(e: unknown, cause: string, reading = false) {
		const refused = e instanceof WorkspaceError && [401, 403, 404].includes(e.status);
		if (reading && error && (!unreached || (unsure && !refused))) return;
		unsure = false;
		unreached = reading; errorDetail = e;
		error = !(e instanceof WorkspaceError) ? cause : e.status === 401 ? $_('office.trouble.signin.title') : reading && (e.status === 403 || e.status === 404) ? $_('audience_ws.no_access') : cause;
	}
	/** Whether a click still waits to be told what became of it. That says more than that the server can't be reached. */
	let unsure = false, doubts = 0;
	function noAnswer(e: unknown) { error = ''; fail(e, $_('audience_ws.no_answer'), true); unsure = true; doubts++; }
	function apply(next: State) {
		if (next.id !== sessionId) throw new Error('Server returned a different presentation.');
		if (presentationState && next.sequence < presentationState.sequence) return;
		if (presentationState && !presentationState.canControl && next.canControl && !next.ended && !taking) toast($_('audience_ws.you_present'), { tone: 'info', timeout: 10_000 });
		if (presentationState && next.edition !== presentationState.edition && !next.slides) throw new Error('The presented revision changed; reload its approved slides.');
		if (next.slides) slides = next.slides;
		presentationState = next;
		if (!slides.some((slide) => slide.id === independentId)) independentId = next.slideId;
		if (next.ended) { slides = []; pointer = null; }
		if (next.canControl && next.artifactId && notesFor !== next.artifactId) void loadNotes(next.artifactId);
		if (!next.canControl) { notes = {}; notesFor = ''; pointer = null; }
	}
	async function loadNotes(id: string) {
		const owner = scope, own = epoch, room = sessionId;
		if (!owner) return;
		notesFor = id;
		try {
			const storage = await import('./privateNotes');
			const result = await storage.readPrivateNotes(owner, id);
			if (current(own, owner, room) && presentationState?.artifactId === id && presentationState.canControl) notes = result;
		} catch (e) { if (current(own, owner, room)) privateError = e instanceof Error ? e.message : String(e); }
	}
	async function refresh() {
		const owner = scope, id = sessionId, own = epoch;
		if (!owner || !id || loading || disposed) return;
		loading = true;
		const before = doubts;
		try {
			const suffix = presentationState ? `?edition=${encodeURIComponent(presentationState.edition)}` : '';
			const next = await request<State>(owner, `/presentations/${id}${suffix}`, undefined, undefined, abort.signal);
			if (!current(own, owner, id)) return;
			apply(next);
			// What was asked before the click can't say what became of it. The next answer does, and after the end none comes.
			if (unreached && (before === doubts || next.ended)) error = '';
		} catch (e) { if (current(own, owner, id)) fail(e, $_('audience_ws.unreachable'), true); }
		finally {
			if (current(own, owner, id)) {
				loading = false;
				if (timer) clearTimeout(timer);
				if (!presentationState?.ended) timer = setTimeout(() => void refresh(), document.hidden ? 4000 : 1200);
			}
		}
	}
	function open(id: string) {
		if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) { fail(null, $_('audience_ws.bad_link')); return; }
		epoch++;
		if (timer) clearTimeout(timer);
		abort.abort();
		abort = new AbortController();
		loading = false; busy = false; beatBusy = false; lastBeat = 0;
		presentationState = null; slides = []; follow = true; sessionId = id; notes = {}; notesFor = ''; pointer = null; questionDraft = ''; questionId = crypto.randomUUID(); started = Date.now(); elapsed = 0; error = '';
		void refresh();
		const owner = scope, own = epoch;
		if (owner) void import('./privateNotes')
			.then((storage) => storage.readPrivateNotes(owner, `session:${id}`))
			.then((saved) => { if (current(own, owner, id)) { questionDraft = saved.question || ''; questionSlide = saved.slide || ''; questionId = saved.id || crypto.randomUUID(); } })
			.catch((e) => { if (current(own, owner, id)) privateError = e.message; });
	}
	function fromAddress() {
		try {
			let id = address.trim();
			if (id.includes('://')) {
				const url = new URL(id);
				if (!scope || new URL(scope.server).origin !== url.origin) { fail(null, $_('audience_ws.other_server')); return; }
				id = url.searchParams.get('workspaceSession') || '';
			}
			open(id);
		} catch (e) { fail(e, $_('audience_ws.bad_link')); }
	}
	/** The server itself said no. After anything else it may have done it, and only the answer got lost. */
	const answered = (e: unknown) => e instanceof WorkspaceError && e.status < 500;
	async function command(action: string, extra: Record<string, unknown> = {}) {
		const owner = scope, state = presentationState, id = sessionId, own = epoch;
		if (!owner || !state || busy) return;
		// The server refuses the rest until somebody goes on, and the notice above the slide says so.
		if (state.controllerLost && !['resume', 'handoff', 'end'].includes(action)) return;
		busy = true;
		// The usual 45 seconds are too long for somebody who stands in front of people.
		const wait = new AbortController(), leave = () => wait.abort(abort.signal.reason), late = setTimeout(() => wait.abort(new DOMException('No answer in time.', 'TimeoutError')), 20_000);
		abort.signal.addEventListener('abort', leave, { once: true });
		try {
			// Which slides are here already: the answer to a click needn't bring them all again.
			const address = `/presentations/${id}?edition=${encodeURIComponent(state.edition)}`;
			const send = (sequence: number) => request<State>(owner, address, { action, generation: state.generation, sequence, ...extra }, undefined, wait.signal);
			const result = await send(state.sequence).catch(async (e) => {
				if (!(e instanceof WorkspaceError) || e.status !== 409) throw e;
				// A question came in, and this page didn't know yet. The slides are as this person saw them, so the click counts.
				const now = await request<State>(owner, address, undefined, undefined, wait.signal);
				if ((['canControl', 'generation', 'edition', 'slideId', 'blank', 'paused', 'controllerLost'] as const).some((key) => now[key] !== state[key])) {
					// A click before this one had worked and only its answer got lost, or somebody else has the slides now. What the server says is shown; who gets the slides, and the end, nobody decides on an old picture.
					if (['handoff', 'end'].includes(action)) throw e;
					return now;
				}
				return send(now.sequence);
			});
			if (current(own, owner, id)) { apply(result); error = ''; lastBeat = 0; }
		} catch (e) {
			if (!current(own, owner, id)) return;
			if (timer) clearTimeout(timer);
			if (!answered(e)) {
				// No answer came, or only one from a proxy, so nobody knows yet whether the others see it. What the server says next is right, and takes this away.
				noAnswer(e);
			} else { const { status } = e as WorkspaceError; fail(e, $_(action === 'handoff' && extra.targetUserId !== $currentUser?.dbUserId && (status === 400 || status === 404 || (status === 403 && presentationState?.mayAsk !== false)) ? 'audience_ws.cannot_present' : status === 403 && presentationState?.mayAsk === false ? 'audience_ws.cannot_write' : status === 409 ? 'office.trouble.at_once' : 'audience_ws.command_failed')); }
			void refresh();
		} finally { clearTimeout(late); abort.signal.removeEventListener('abort', leave); if (current(own, owner, id)) busy = false; }
	}
	let taking = false;
	/** Whoever got the slides never came, or is gone. They go on where they stopped. */
	async function takeBack() {
		const me = $currentUser?.dbUserId;
		if (!me || taking) return;
		taking = true;
		try {
			await command('handoff', { targetUserId: me });
			if (presentationState?.canControl && presentationState.paused) await command('resume');
		} finally { taking = false; }
	}
	async function heartbeat() {
		const owner = scope, state = presentationState, id = sessionId, own = epoch;
		if (!owner || !state?.canControl || state.ended || state.controllerLost || beatBusy || disposed) return;
		if (!pointerChanged && Date.now() - lastBeat < (laser && pointer ? 1500 : 3000)) return;
		beatBusy = true; pointerChanged = false; lastBeat = Date.now();
		try { await request(owner, `/presentations/${id}/heartbeat`, { generation: state.generation, pointer: laser && follow && pointer?.slideId === state.slideId ? pointer : null }, undefined, abort.signal); }
		catch (e) {
			if (!current(own, owner, id)) return;
			// Somebody else has the slides now, or this person may not write here any more: the next answer says which.
			if (e instanceof WorkspaceError && [403, 409].includes(e.status)) { if (timer) clearTimeout(timer); void refresh(); }
			else fail(e, $_('audience_ws.lost_contact'), true);
		}
		finally { if (current(own, owner, id)) beatBusy = false; }
	}
	// The mouse rests while the slides go on by key: the dot stays where it is, on the new slide.
	$effect(() => {
		const id = selected?.id;
		untrack(() => { if (id && pointer && pointer.slideId !== id) { pointer = { ...pointer, slideId: id }; pointerChanged = true; } });
	});
	function point(event: PointerEvent) {
		if (!presenter || !laser || !follow || !selected || !slideFrame) return;
		const bounds = slideFrame.getBoundingClientRect();
		if (!bounds.width || !bounds.height) return;
		pointer = { x: Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)), y: Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height)), slideId: selected.id };
		pointerChanged = true;
	}
	function move(direction: number) {
		const index = Math.max(0, Math.min(slides.length - 1, selectedIndex + direction)), slide = slides[index];
		if (!slide) return;
		goTo(slide.id);
	}
	function goTo(id: string) {
		if (presenter && follow) void command('slide', { slideId: id });
		else { follow = false; independentId = id; }
	}
	function key(event: KeyboardEvent) {
		if (!onScreen(root)) return;
		// Nothing has the keyboard right after the start or a click on the slide: then the keys are for the show.
		if (document.activeElement && document.activeElement !== document.body && !root?.contains(document.activeElement) && !document.fullscreenElement) return;
		if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement || event.target instanceof HTMLTextAreaElement || (event.target instanceof HTMLElement && event.target.isContentEditable)) return;
		if (event.key === 'ArrowRight' || event.key === 'PageDown') { event.preventDefault(); move(1); }
		else if (event.key === 'ArrowLeft' || event.key === 'PageUp') { event.preventDefault(); move(-1); }
	}
	async function fullscreen() {
		try { if (document.fullscreenElement) await document.exitFullscreen(); else await panel?.requestFullscreen(); }
		catch (e) { fail(e, $_('audience_ws.no_fullscreen')); }
	}
	function stageQuestion(text: string) {
		if (!scope || !selected) return;
		if (!questionDraft) questionSlide = selected.id;
		questionDraft = text;
		const owner = scope, id = sessionId, own = epoch, slide = questionSlide, draftId = questionId;
		draftWrites = draftWrites.catch(() => {}).then(async () => {
			const storage = await import('./privateNotes');
			await storage.savePrivateNote(owner, `session:${id}`, 'question', text);
			await storage.savePrivateNote(owner, `session:${id}`, 'slide', slide);
			await storage.savePrivateNote(owner, `session:${id}`, 'id', draftId);
		}).catch((e) => { if (current(own, owner, id)) privateError = e.message; });
	}
	/** Tells the server which slides are here already, so the answer doesn't bring them all again. */
	const known = () => (presentationState ? `?edition=${encodeURIComponent(presentationState.edition)}` : '');
	async function ask() {
		const owner = scope, id = sessionId, own = epoch;
		if (!owner || busy || !questionDraft.trim()) return;
		busy = true;
		try {
			await draftWrites;
			const next = await request<State>(owner, `/presentations/${id}/questions${known()}`, { action: 'add', id: questionId, slideId: questionSlide || selected?.id, body: questionDraft }, undefined, abort.signal);
			if (!current(own, owner, id)) return;
			apply(next);
			// It had arrived before, only the answer got lost, and what was corrected since isn't in it.
			const earlier = next.questions.find((item) => item.id === questionId);
			questionId = crypto.randomUUID();
			if (earlier && earlier.body !== questionDraft) { stageQuestion(questionDraft); fail(null, $_('audience_ws.earlier_arrived')); return; }
			stageQuestion(''); error = '';
		} catch (e) { if (current(own, owner, id)) fail(e, $_(answered(e) ? 'audience_ws.question_failed' : 'audience_ws.question_unsure')); }
		finally { if (current(own, owner, id)) busy = false; }
	}
	async function resolveQuestion(question: Question) {
		const owner = scope, id = sessionId, own = epoch;
		if (!owner || busy) return;
		busy = true;
		try {
			const next = await request<State>(owner, `/presentations/${id}/questions${known()}`, { action: question.resolved ? 'reopen' : 'resolve', id: question.id }, undefined, abort.signal);
			if (current(own, owner, id)) { apply(next); error = ''; }
		} catch (e) { if (current(own, owner, id)) { if (answered(e)) fail(e, $_('audience_ws.question_update_failed')); else noAnswer(e); } }
		finally { if (current(own, owner, id)) busy = false; }
	}
	async function copyLink() {
		if (!scope) return;
		try {
			await navigator.clipboard.writeText(presentationLink(scope.server, sessionId));
			toast($_('audience_ws.link_copied'), { tone: 'info', timeout: 6000 });
		} catch (e) { fail(e, $_('audience_ws.clipboard')); }
	}
	function passControl() {
		if (!/^[1-9]\d*$/.test(handoff)) return;
		const target = Number(handoff);
		handoffOpen = false;
		void command('handoff', { targetUserId: target });
	}

	/** A phone's bar has room for two: what ends the show or asks about it, and this menu with the rest. */
	const browseAction = $derived(follow
		? { id: 'browse', label: $_('audience_ws.browse'), icon: 'columns' as const, onSelect: () => { follow = false; independentId = presentationState?.slideId ?? ''; } }
		: { id: 'follow', label: $_('audience_ws.follow'), icon: 'present' as const, onSelect: () => { follow = true; independentId = presentationState?.slideId ?? ''; } });
	const moreItems = $derived.by((): MenuEntry[] => [
		...($isMobile && presentationState && !presentationState.ended ? [browseAction] : []),
		...($isMobile ? [{ id: 'fullscreen', label: $_(isFullscreen ? 'audience_ws.exit_fullscreen' : 'audience_ws.fullscreen'), icon: isFullscreen ? 'collapse' : 'expand', disabled: !selected, onSelect: () => void fullscreen() } satisfies MenuEntry] : []),
		{ id: 'link', label: $_('audience_ws.copy_link'), icon: 'link', onSelect: () => void copyLink() },
		...(presenter
			? [{ id: 'handoff', label: $_('audience_ws.pass'), icon: 'users', hint: $_('audience_ws.pass_hint'), disabled: busy, onSelect: () => { handoff = ''; handoffOpen = true; } } satisfies MenuEntry]
			: []),
		// It is theirs: they can end it whoever has the slides.
		...(starter ? [{ id: 'end', label: $_('audience_ws.end'), icon: 'x', danger: true, disabled: busy, onSelect: () => void command('end') } satisfies MenuEntry] : [])
	]);
	const jumpItems = $derived<MenuEntry[]>(slides.map((slide, index) => ({ id: slide.id, label: `${index + 1}. ${slide.title || $_('audience_ws.untitled')}`, keepCase: true, role: 'menuitemradio', checked: slide.id === selected?.id, onSelect: () => goTo(slide.id) })));
	const headerActions = $derived.by((): StageHeaderAction[] => {
		const state = presentationState;
		if (!state) return [];
		const list: StageHeaderAction[] = [];
		if (!state.ended && !$isMobile) list.push({ ...browseAction, variant: follow ? 'quiet' : 'primary' });
		if (!presenter) list.push({ id: 'questions', label: openQuestions ? $_('audience_ws.questions_open', { values: { count: openQuestions } }) : $_('audience_ws.questions'), icon: 'chat', iconOnly: true, pressed: columnOpen, onSelect: () => { columnOpen = !columnOpen; } });
		if (!$isMobile) list.push({ id: 'fullscreen', label: $_(isFullscreen ? 'audience_ws.exit_fullscreen' : 'audience_ws.fullscreen'), icon: isFullscreen ? 'collapse' : 'expand', iconOnly: true, disabled: !selected, onSelect: () => void fullscreen() });
		if (presenter && !state.ended) list.push({ id: 'end', label: $_('audience_ws.end'), variant: 'danger', disabled: busy, onSelect: () => void command('end') });
		list.push({ id: 'more', label: $_('audience_ws.options'), icon: 'more', iconOnly: true, onSelect: (anchor) => { moreAnchor = anchor; moreOpen = !moreOpen; } });
		return list;
	});
	$effect(() => {
		const tags: StageHeaderTag[] = [{ label: $_('maturity.preview'), kind: 'maturity' }];
		if (stateWord) tags.push({ label: stateWord });
		setStageHeader(HEADER_OWNER, {
			view: OFFICE_TOOL_VIEW.audience,
			title: $_('audience_ws.title'),
			scope: tags,
			status: slides.length && selected ? place : undefined,
			actions: headerActions
		});
	});

	onMount(() => {
		const onFullscreen = () => { isFullscreen = !!document.fullscreenElement && document.fullscreenElement === panel; };
		document.addEventListener('fullscreenchange', onFullscreen);
		void captureScope().then((owner) => {
			if (disposed || !owner.isCurrent()) return;
			scope = owner;
			unsubscribe = targets.subscribe((value) => { if (value.audience && value.audience !== previous) { previous = value.audience; if (value.audience.sessionId) open(value.audience.sessionId); } });
		}).catch((e) => { if (!disposed) fail(e, $_('audience_ws.unreachable')); });
		beatTimer = setInterval(() => void heartbeat(), 250);
		clock = setInterval(() => (elapsed = Math.floor((Date.now() - started) / 1000)), 1000);
		return () => document.removeEventListener('fullscreenchange', onFullscreen);
	});
	onDestroy(() => { disposed = true; epoch++; unsubscribe(); abort.abort(); if (timer) clearTimeout(timer); if (beatTimer) clearInterval(beatTimer); if (clock) clearInterval(clock); clearStageHeader(HEADER_OWNER); });
</script>

<svelte:window onkeydown={key} />

<section class="wabi-workspace room" bind:this={root} aria-label={$_('audience_ws.title')}>
	{#if error}
		<Notice class="present-notice" title={error} text={!unreached || presenter ? undefined : $_(slides.length ? 'audience_ws.still' : 'audience_ws.check_link')} error={errorDetail} ondismiss={() => (error = '')} dismissLabel={$_('common.dismiss')}>
			{#snippet actions()}{#if sessionId && unreached}<button type="button" class="w-btn w-btn--sm" onclick={() => void refresh()}>{$_('audience_ws.reconnect')}</button>{/if}{/snippet}
		</Notice>
	{/if}
	{#if privateError}<Notice class="present-notice" title={$_('audience_ws.unsaved')} text={$_('audience_ws.unsaved_text')} error={privateError} />{/if}
	{#if presenter && presentationState?.mayAsk === false && !presentationState.ended}<Notice class="present-notice" title={$_('audience_ws.cannot_write')} />{/if}
	{#if presenter && presentationState?.controllerLost && !presentationState.ended && presentationState.mayAsk !== false}<Notice class="present-notice" tone="info" title={$_('audience_ws.was_away')} text={$_('audience_ws.was_away_text')}>
		{#snippet actions()}<button type="button" class="w-btn w-btn--sm" disabled={busy} onclick={() => void command('resume')}>{$_('audience_ws.go_on')}</button>{/snippet}
	</Notice>{/if}
	{#if starter && presentationState?.controllerLost}<Notice class="present-notice" tone="info" title={$_('audience_ws.gone_title')} text={$_('audience_ws.gone_text')}>
		{#snippet actions()}<button type="button" class="w-btn w-btn--sm" disabled={busy} onclick={() => void takeBack()}>{$_('audience_ws.take_back')}</button>{/snippet}
	</Notice>{/if}

	{#if !sessionId}
		<div class="room-join">
			<Icon name="present" size={28} class="room-join__glyph" />
			<h2 class="room-join__title">{$_('audience_ws.join_title')}</h2>
			<p class="room-join__text">{$_('audience_ws.join_text')}</p>
			<form class="room-join__form" onsubmit={(event) => { event.preventDefault(); fromAddress(); }}>
				<input class="w-field" aria-label={$_('audience_ws.link')} placeholder={$_('audience_ws.link')} bind:value={address} />
				<button type="submit" class="w-btn w-btn--primary" disabled={!scope || !address.trim()}>{$_('audience_ws.join')}</button>
			</form>
		</div>
	{:else}
		<div class="room-body" class:room-body--column={column}>
			<div class="room-stage" bind:this={panel}>
				<div class="room-fit">
					{#if selected}
						<!-- The presented slide is real text for assistive tech; it is not an image. -->
						<div class="room-frame" bind:this={slideFrame} style:--present-ratio={ratio} onpointermove={point} onpointerleave={() => { pointer = null; pointerChanged = true; }}>
							<AudienceSlideView slide={selected} aspect={ratio} blank={follow && presentationState?.blank} />
							{#if displayPointer && follow && displayPointer.slideId === selected.id && !presentationState?.blank}<span class="laser-dot" style:left={`${displayPointer.x * 100}%`} style:top={`${displayPointer.y * 100}%`} aria-hidden="true"></span>{/if}
						</div>
					{:else if presentationState?.ended}
						<div class="room-empty" role="status"><p class="room-empty__title">{$_('audience_ws.over_title')}</p><p class="room-empty__text">{$_('audience_ws.over_text')}</p><button type="button" class="w-btn w-btn--quiet" onclick={() => openWorkspace('present')}>{$_('audience_ws.to_decks')}</button></div>
					{:else}
						<div class="room-empty" role="status"><p class="room-empty__title">{$_('audience_ws.loading')}</p><p class="room-empty__text">{$_('audience_ws.loading_text')}</p></div>
					{/if}
				</div>
				{#if presentationState && !presentationState.ended && slides.length}
					<div class="w-tool present-transport room-transport" role="toolbar" aria-label={$_('audience_ws.controls')}>
						<Tooltip text={$_('audience_ws.previous')} shortcut="←" placement="top"><button type="button" class="w-ibtn" aria-label={$_('audience_ws.previous')} disabled={busy || selectedIndex <= 0} onclick={() => move(-1)}><Icon name="chevLeft" /></button></Tooltip>
						<button type="button" class="w-btn w-btn--quiet w-btn--sm present-transport__count" aria-haspopup="menu" aria-expanded={jumpOpen} aria-label={`${place}. ${$_('audience_ws.go_to')}`} onclick={(event) => { jumpAnchor = event.currentTarget; jumpOpen = !jumpOpen; }}>{selectedIndex + 1} / {slides.length}</button>
						<Tooltip text={$_('audience_ws.next_slide')} shortcut="→" placement="top"><button type="button" class="w-ibtn" aria-label={$_('audience_ws.next_slide')} disabled={busy || selectedIndex >= slides.length - 1} onclick={() => move(1)}><Icon name="chevRight" /></button></Tooltip>
						{#if presenter}
							<span class="w-tool__sep" aria-hidden="true"></span>
							<Tooltip text={$_(presentationState.blank ? 'audience_ws.unblank' : 'audience_ws.blank')} placement="top"><button type="button" class="w-ibtn" aria-label={$_('audience_ws.blank')} aria-pressed={presentationState.blank} disabled={busy || presentationState.controllerLost} onclick={() => void command('blank')}><Icon name="eyeOff" /></button></Tooltip>
							<button type="button" class="w-btn w-btn--quiet w-btn--sm" aria-pressed={presentationState.paused} disabled={busy} onclick={() => void command(presentationState!.paused ? 'resume' : 'pause')}>{$_(presentationState.paused ? 'audience_ws.resume' : 'audience_ws.pause')}</button>
							<Tooltip text={$_(laser ? 'audience_ws.laser_on' : 'audience_ws.laser')} placement="top"><button type="button" class="w-ibtn" aria-label={$_('audience_ws.laser')} aria-pressed={laser} onclick={() => { laser = !laser; pointer = null; pointerChanged = true; }}><Icon name="pointer" /></button></Tooltip>
						{/if}
					</div>
				{/if}
			</div>
			{#if column && presentationState}
				<aside class="room-column" aria-label={$_(presenter ? 'audience_ws.presenter_column' : 'audience_ws.slide_questions')}>
					{#if presenter}
						<div class="room-column__head">
							<Segmented label={$_('audience_ws.presenter_column')} class="room-column__seg" value={columnTab} options={[{ value: 'notes', label: $_('audience_ws.notes') }, { value: 'questions', label: openQuestions ? `${$_('audience_ws.questions')} ${openQuestions}` : $_('audience_ws.questions') }]} onchange={(value) => (columnTab = value as 'notes' | 'questions')} />
							<span class="room-column__clock" title={$_('audience_ws.elapsed')}>{Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, '0')}</span>
						</div>
					{:else}
						<div class="room-column__head">
							<h2 class="room-column__title">{$_('audience_ws.slide_questions')}</h2>
							<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('audience_ws.close_questions')} onclick={() => (columnOpen = false)}><Icon name="x" /></button>
						</div>
					{/if}
					<div class="room-column__body">
						{#if tab === 'notes'}
							<div class="present-notes__head room-column__kicker"><h3 class="w-kicker present-notes__title">{$_('audience_ws.notes')}</h3><span class="w-tag present-notes__scope" title={$_('audience_ws.private_hint')}>{$_('office.present.private_notes')}</span></div>
							<p class="present-show__note" class:present-show__note--empty={!selected || !notes[selected.id]}>{selected && notes[selected.id] ? notes[selected.id] : $_('audience_ws.no_notes')}</p>
							{#if nextSlide}
								<h3 class="w-kicker present-notes__title">{$_('audience_ws.next')}</h3>
								<div class="present-show__next" aria-hidden="true"><AudienceSlideView slide={nextSlide} aspect={ratio} /></div>
								<p class="present-show__next-title">{nextSlide.title || $_('audience_ws.untitled')}</p>
							{:else}
								<p class="present-show__note present-show__note--empty">{$_('audience_ws.last')}</p>
							{/if}
						{:else}
							{#if !presentationState.ended && !presenter && presentationState.mayAsk === false}
								<p class="present-show__note">{$_('audience_ws.cannot_ask')}</p>
								{#if questionDraft}<p class="room-question__body">{questionDraft}</p>{/if}
							{:else if !presentationState.ended && !presenter}
								<div class="room-ask">
									<textarea class="w-field present-area present-area--short" aria-label={$_('audience_ws.question')} value={questionDraft} readonly={busy} maxlength="2000" oninput={(event) => stageQuestion(event.currentTarget.value)} placeholder={$_('audience_ws.ask')}></textarea>
									<div class="room-ask__foot">
										<span class="present-hint">{$_(questionDraft ? 'audience_ws.ask_kept' : 'audience_ws.ask_seen')}</span>
										<button type="button" class="w-btn w-btn--primary w-btn--sm" disabled={busy || !questionDraft.trim()} onclick={() => void ask()}>{$_('audience_ws.post')}</button>
									</div>
								</div>
							{/if}
							{#each presentationState.questions || [] as question (question.id)}
								<article class="room-question" class:room-question--resolved={question.resolved}>
									<p class="room-question__by"><strong>{question.authorName}</strong><span class="room-question__state">{$_(question.resolved ? 'audience_ws.resolved' : 'audience_ws.open')}</span></p>
									<p class="room-question__body">{question.body}</p>
									<div class="room-question__foot">
										<button type="button" class="w-btn w-btn--quiet w-btn--sm room-question__slide" onclick={() => { follow = false; independentId = question.slideId; }}>{slides.find((slide) => slide.id === question.slideId)?.title || $_('audience_ws.earlier')}</button>
										{#if presenter}<button type="button" class="w-btn w-btn--sm" disabled={busy} onclick={() => void resolveQuestion(question)}>{$_(question.resolved ? 'audience_ws.reopen' : 'audience_ws.resolve')}</button>{/if}
									</div>
								</article>
							{:else}
								<p class="present-show__note present-show__note--empty">{$_('audience_ws.no_questions')}</p>
							{/each}
						{/if}
					</div>
				</aside>
			{/if}
		</div>
		<p class="sr-only" aria-live="polite">{announcement}</p>
	{/if}
</section>

<Menu label={$_('audience_ws.options')} anchor={moreAnchor} bind:open={moreOpen} items={moreItems} align="end" heading={$_('audience_ws.title')} subheading={$_('audience_ws.options_text')} />
<Menu label={$_('audience_ws.go_to')} anchor={jumpAnchor} bind:open={jumpOpen} items={jumpItems} heading={$_('audience_ws.slides')} />

<BaseModal isOpen={handoffOpen} onClose={() => (handoffOpen = false)} size="sm" padded title={$_('audience_ws.pass_title')}>
	<div class="present-dialog">
		<p class="present-dialog__truth">{$_('audience_ws.pass_text')}</p>
		<label class="present-field">
			<span class="w-label">{$_('audience_ws.new_presenter')}</span>
			<span class="w-field">
				<select aria-label={$_('audience_ws.new_presenter')} bind:value={handoff}>
					<option value="" disabled>{$_('audience_ws.choose')}</option>
					{#each people as person (person.dbUserId)}<option value={String(person.dbUserId)}>{person.username}</option>{/each}
				</select>
			</span>
		</label>
	</div>
	<div slot="footer" class="w-dialog__foot">
		<button type="button" class="w-btn w-btn--quiet" onclick={() => (handoffOpen = false)}>{$_('common.cancel')}</button>
		<button type="button" class="w-btn w-btn--primary" disabled={busy || !/^[1-9]\d*$/.test(handoff)} onclick={passControl}>{$_('audience_ws.pass_title')}</button>
	</div>
</BaseModal>

<style>
	/* The laser is drawn over slide content, so it uses slide-content colours, not theme roles. */
	.laser-dot {
		--slide-laser: #e5484d;
		--slide-laser-core: #fff3c4;
		position: absolute;
		width: 13px;
		height: 13px;
		border-radius: 50%;
		background: var(--slide-laser-core);
		box-shadow: 0 0 4px 2px var(--slide-laser);
		transform: translate(-50%, -50%);
		pointer-events: none;
	}
</style>
