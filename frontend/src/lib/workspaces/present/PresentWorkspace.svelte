<!--
	Present (design contract §8.8; integration candidate, PREVIEW).

	Row A is the office editor header (ArtifactShell): the crumb back to the library, PREVIEW, the
	deck title, its locality and save state, the Edit | Present segment, then the split primary
	"Present ▾" (main: present locally from the first slide; menu: Present locally, from this slide,
	Present to channel…, and the live room's actions), Share… and ⋯ (exports with their truths).

	Edit: a 168px filmstrip of real thumbnails (the current slide ringed in --w-accent; arrows move,
	Ctrl + M new slide, Ctrl + Shift + D duplicate, Ctrl + Up / Down (or Alt + arrows) reorder,
	Ctrl + Shift + Up / Down to start / end, Delete removes, right-click for the slide menu), the slide centred on a
	--w-sink pasteboard with the private speaker notes under it, and the 272px inspector
	(Slide | Object, NativeSlideDesigner).

	Present: the local show in center stage: the slide as large as the stage allows on a dark
	surface, a transport (‹ 2 / 5 › · Blank · Notes · Fullscreen · End), keyboard control
	(←/→/↑/↓, PageUp/PageDown, Space, N/P, Backspace, a number then Enter, Home/End, B and W for a black or white screen, F, Esc) and the speaker notes only when asked for.
	Slide changes are announced politely.

	Errors are one notice at the top of the stage (our sentences; anything else is logged and the
	action's cause stands in). Long work (imports, exports, starting a room) shows an info notice,
	with Cancel only while an import can be cancelled. Every dialog is the centred kit dialog.
-->
<script lang="ts">
	import PresentedVersion from './PresentedVersion.svelte';
	import NativeSlideDesigner from './NativeSlideDesigner.svelte';
	import OfficeConversion from './OfficeConversion.svelte';
	import { editionFingerprint } from './versionPreview';
	import { askedStart, forgetStart } from './askedStart';
	import { resolveSlideSelection } from './selection';
	import { slideAnchor, objectAnchor } from '../anchors';
	import { onMount, onDestroy, tick as settled } from 'svelte';
	import { onScreen } from '$lib/onScreen';
	import { channels } from '$lib/channelStore';
	import ArtifactShell from '../ArtifactShell.svelte';
	import ArtifactLibrary from '../ArtifactLibrary.svelte';
	import AudienceSlideView from '../AudienceSlide.svelte';
	import type { OfficeHeaderModes } from '../OfficeEditorHeader.svelte';
	import { ArtifactSession, createArtifact, openArtifact, editText, download, readPrivateNotes, savePrivateNote, from64, Y } from '../session';
	import { captureScope, request, targets, openWorkspace, presentationLink, registerWorkspaceDisposer, WorkspaceError, type Scope, type AudienceState, type AudienceSlide } from '../bridge';
	import { Said, serverWords, spoken, type Phrase } from '../serverWords';
	import { initialize, readSlides, collection, addSlide, newSlide as addShown, moveSlide, removeSlide, removedSlides, restoreSlide, audienceSlides, validateNative, fromMarkdown, tooLong, fitRatio, MOST_PRESENTED, type DeckSlide } from './model';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Menu from '$lib/components/ui/Menu.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import Switch from '$lib/components/ui/Switch.svelte';
	import Tooltip from '$lib/components/ui/Tooltip.svelte';
	import type { MenuEntry } from '$lib/components/context-menu/ContextMenu.svelte';
	import type { StageHeaderAction } from '$lib/stageHeader';
	import { isMobile } from '$lib/layoutStoreStates';
	import { isMobileTauri } from '$lib/tauri-platform';
	import { toast } from '$lib/toast';
	import { _ } from '$lib/i18n';
	import { askCounts, SLIDE_BODY, SLIDE_TITLE, tooMany, typed, type Counts } from '../textLimits';
	import '../workspace.css';
	import '../slides.css';
	import './present.css';

	type Proposal = { title: string; aspect: number; slides: Omit<AudienceSlide, 'id'>[]; warnings: Phrase[]; source?: File };

	let scope = $state<Scope | null>(null), active = $state<ArtifactSession | null>(null);
	let tick = $state(0), busy = $state(false), error = $state(''), errorDetail = $state<unknown>(null), progress = $state(''), importing = $state(false);
	let selectedId = $state(''), selectedObject = $state<string | null>(null);
	let note = $state(''), noteStatus = $state(''), notes = $state<Record<string, string>>({});
	let noteChain: Promise<void> = Promise.resolve();
	let stop = () => {}, unregisterNotes = () => {};
	let disposed = false, epoch = 0, previous: unknown;
	let importAbort = new AbortController();
	let imageInput = $state<HTMLInputElement>(), filmList = $state<HTMLOListElement>(), showStage = $state<HTMLDivElement>();
	let presented = $state<PresentedVersion>();
	let pendingOffice = $state<File | null>(null);
	let proposed = $state<Proposal | null>(null), previewOpen = $state(false);
	let channelId = $state(''), startOpen = $state(false), uploaded = $state(false), startPreview = $state<AudienceSlide[]>([]), startAspect = $state(16 / 9);
	let mode = $state<'edit' | 'present'>('edit');
	let show = $state<{ slides: AudienceSlide[]; index: number; blank: boolean; white: boolean; aspect: number }>({ slides: [], index: 0, blank: false, white: false, aspect: 16 / 9 });
	/** Digits typed in the show, waiting for Enter to jump to that slide. */
	let digits = $state('');
	let notesOpen = $state(false), fullscreen = $state(false), idle = $state(false);
	let idleTimer: ReturnType<typeof setTimeout> | undefined;
	let roomId = $state('');
	let presentAnchor = $state<HTMLElement | null>(null), presentOpen = $state(false);
	/** The stage width: below ROW_A_ROOM the Edit | Present segment moves into ⋯ as radio rows. */
	let stageWidth = $state(0);
	const ROW_A_ROOM = 1040;
	let slideMenuAnchor = $state<HTMLElement | null>(null), slideMenuOpen = $state(false), slideMenuId = $state('');

	const slides = $derived.by(() => { tick; return active ? readSlides(active.data) : []; });
	const current = $derived(slides.find((s) => s.id === selectedId) || slides[0] || null);
	const currentIndex = $derived(slides.findIndex((s) => s.id === current?.id));
	const aspect = $derived.by(() => { tick; return active ? Number(active.data.get('aspect') || 16 / 9) : 16 / 9; });
	const editable = $derived.by(() => { tick; return active?.editable || false; });
	const liveTitle = $derived.by(() => { tick; return active?.title || ''; });
	const visibleCount = $derived(slides.filter((s) => !s.hidden).length);
	const shown = $derived(show.slides[show.index] || null);
	const RATIOS = [{ value: '16:9', ratio: 16 / 9 }, { value: '4:3', ratio: 4 / 3 }, { value: '1:1', ratio: 1 }];
	const ratioKey = $derived(RATIOS.find((item) => Math.abs(item.ratio - aspect) < 0.001)?.value || 'own');

	$effect(() => { if (current && current.id !== selectedId) select(current.id); });

	function select(id: string) {
		selectedObject = null;
		selectedId = id;
		full = null;
		note = notes[id] || '';
		noteStatus = '';
	}
	/** Our own sentences show; a browser or library failure is logged and the action's cause stands in. */
	const slideName = (number: number) => $_('office.slides.number', { values: { number } });
	function fail(e: unknown, cause: string) {
		errorDetail = e;
		error = spoken(e, $_, $_('office.trouble.present'), cause);
	}
	/** A quick edit on this device: no busy state, a notice only if it fails. */
	function attempt(fn: () => void, cause = $_('office.slides.change_failed')) {
		error = '';
		try { fn(); } catch (e) { fail(e, cause); }
	}
	/** Longer work. `label` shows as the busy notice ("Preparing the PDF…"). */
	async function run(fn: () => Promise<void>, cause: string, label = '') {
		busy = true; error = ''; progress = label;
		try { await fn(); }
		catch (e) { if (!disposed) fail(e, cause); }
		finally { if (!disposed) { busy = false; progress = ''; importing = false; } }
	}

	async function use(session: ArtifactSession) {
		const ticket = ++epoch;
		const valid = () => !disposed && !!scope?.isCurrent() && ticket === epoch;
		if (!valid()) { await session.close(); return; }
		await noteChain;
		if (!valid()) { await session.close(); return; }
		const savedNotes = await readPrivateNotes(session.scope, session.id);
		if (!valid()) { await session.close(); return; }
		const prior = active;
		if (prior && prior !== session && !(await prior.close())) { await session.close(); throw new Said($_('office.slides.not_saved_yet')); }
		if (!valid()) { await session.close(); return; }
		stop();
		active = session;
		mode = 'edit';
		stop = session.state.subscribe((v) => { tick = v.tick; });
		notes = savedNotes;
		const first = readSlides(session.data)[0];
		if (first) select(first.id);
		// A deck made from tall phone pictures before the import knew the limits: no server takes it as it is.
		const ratio = Number(session.data.get('aspect') || 16 / 9);
		if (!session.record.meta && fitRatio(ratio) !== ratio) session.data.set('aspect', fitRatio(ratio));
		roomId = session.record.presentationSession || '';
	}
	async function create() { if (scope) await use(await createArtifact(scope, 'present', $_('office.slides.untitled'), (doc) => initialize(doc.getMap('data'), $_('office.slides.untitled'), $_('office.slides.first_text')))); }
	async function open(id: string, anchor?: string) {
		if (!scope) return;
		const session = await openArtifact(scope, id, 'present');
		await use(session);
		if (active !== session || !session.scope.isCurrent()) return;
		const target = resolveSlideSelection(session.data, anchor);
		if (target) { select(target.slideId); selectedObject = target.objectId; }
	}
	async function library() {
		await noteChain;
		if (active && !(await active.close())) throw new Said($_('office.slides.not_saved_yet'));
		await endShow();
		stop();
		active = null;
	}
	function changeText(field: 'title' | 'body', text: string) {
		if (!active || !current || !editable) return;
		const value = collection(active.data).get(current.id)?.get(field);
		if (value instanceof Y.Text) editText(value, text, active.origin);
		else fail(new Said($_('office.slides.text_fixed')), '');
	}
	/** The field the last text didn't fit into. */
	let full = $state<'title' | 'body' | null>(null);
	function write(event: { currentTarget: HTMLInputElement | HTMLTextAreaElement; isComposing?: boolean }, field: 'title' | 'body') {
		const input = event.currentTarget, cut = typed(current?.[field] ?? '', input.value, LIMITS[field]), changed = input.value !== (current?.[field] ?? '');
		// A letter that is still being put together (Chinese, Korean) is judged when it is finished.
		if (cut && event.isComposing) return;
		if (cut) { input.value = cut.text; input.setSelectionRange(cut.caret, cut.caret); }
		// Some browsers report the end of a composed letter twice. The sentence stays until something changes.
		if (cut || changed) full = cut ? field : null;
		changeText(field, input.value);
	}
	function writeProposed(event: { currentTarget: HTMLInputElement | HTMLTextAreaElement; isComposing?: boolean }, slide: { title: string; body: string }, field: 'title' | 'body') {
		const input = event.currentTarget, cut = typed(slide[field], input.value, LIMITS[field]);
		if (cut && event.isComposing) return;
		if (cut) { input.value = cut.text; input.setSelectionRange(cut.caret, cut.caret); }
		slide[field] = input.value;
	}
	/** The field often ends below the edge of the window, and nobody should lose the end of a paste without seeing why. */
	const reveal = (node: HTMLElement) => node.scrollIntoView({ block: 'nearest' });
	const LIMITS = { title: SLIDE_TITLE, body: SLIDE_BODY };
	// A server from before Wabi counted characters takes less in some scripts. It is asked only when that matters.
	let counts = $state<Counts>('characters');
	const near = $derived.by(() => { tick; return !!active?.record.meta && tooLong(slides, 'bytes').length > 0; });
	$effect(() => { void tick; if (near && active) void askCounts(active.scope).then((answer) => { counts = answer; }, () => {}); });
	const long = $derived(near ? tooLong(slides, counts) : []);
	const cause = $derived(long.length ? $_('office.limits.slide', { values: long[0] }) : null);
	async function obstacle(): Promise<string | null> {
		if (!active || !tooLong(readSlides(active.data), 'bytes').length) return null;
		const first = tooLong(readSlides(active.data), await askCounts(active.scope).catch((): Counts => 'characters'))[0];
		return first ? $_('office.limits.slide', { values: first }) : null;
	}
	function set(field: string, value: unknown, id = current?.id) {
		if (!active || !id || !editable) return;
		const session = active;
		session.doc.transact(() => collection(session.data).get(id)?.set(field, value), session.origin);
	}
	function newSlide(duplicate = false, from = current) {
		if (!active || !editable) return;
		const session = active;
		select(addShown(session.data, duplicate && from ? from : { title: $_('office.slides.new_slide'), body: '', layout: 'text' }, from?.id, session.origin));
		void focusFilm();
	}
	function move(direction: number, id = current?.id) {
		if (!active || !id || !editable) return;
		const session = active;
		session.doc.transact(() => moveSlide(session.data, id, direction), session.origin);
		void focusFilm();
	}
	function remove(id = current?.id) {
		if (!active || !id || !editable) return;
		if (slides.length <= 1) throw new Said($_('office.slides.keep_one'));
		const at = slides.findIndex((s) => s.id === id);
		const session = active;
		session.doc.transact(() => removeSlide(session.data, id, counts), session.origin);
		const next = readSlides(active.data);
		const neighbour = next[Math.min(at, next.length - 1)];
		if (neighbour) select(neighbour.id);
		void focusFilm();
	}
	/** Keep keyboard focus on the current slide's thumbnail after it moves or changes. */
	async function focusFilm() {
		const hadFocus = !!filmList?.contains(document.activeElement);
		await settled();
		if (hadFocus) filmList?.querySelector<HTMLButtonElement>(`[data-slide="${CSS.escape(selectedId)}"]`)?.focus();
	}
	/**
	 * PowerPoint's slide keys: Ctrl + M new slide after this one, Ctrl + Shift + D duplicate it,
	 * Ctrl + Up / Down move it, Ctrl + Shift + Up / Down move it to the start / end. (Alt + Up /
	 * Down also move it in the filmstrip.) F5 and Ctrl + N / W / T belong to the browser.
	 */
	function slideShortcut(event: KeyboardEvent, id: string): boolean {
		const mod = (event.ctrlKey || event.metaKey) && !event.altKey;
		const index = slides.findIndex((s) => s.id === id);
		if (!mod || index < 0) return false;
		const lower = event.key.toLowerCase();
		if (!editable) return false;
		if (!event.shiftKey && lower === 'm') { event.preventDefault(); attempt(() => newSlide(false, slides[index]), $_('office.slides.add_slide_failed')); return true; }
		if (event.shiftKey && lower === 'd') { event.preventDefault(); attempt(() => newSlide(true, slides[index]), $_('office.slides.duplicate_failed')); return true; }
		if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
			event.preventDefault();
			const down = event.key === 'ArrowDown';
			const by = event.shiftKey ? (down ? slides.length - 1 - index : -index) : down ? 1 : -1;
			if (by) attempt(() => move(by, id), $_('office.slides.move_failed'));
			return true;
		}
		return false;
	}
	function filmKeys(event: KeyboardEvent, slide: DeckSlide, index: number) {
		if (slideShortcut(event, slide.id)) return;
		const step = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 0;
		if (step && event.altKey) { event.preventDefault(); attempt(() => move(step, slide.id), $_('office.slides.move_failed')); return; }
		if (step || event.key === 'Home' || event.key === 'End') {
			event.preventDefault();
			const target = event.key === 'Home' ? slides[0] : event.key === 'End' ? slides[slides.length - 1] : slides[index + step];
			if (target) { select(target.id); void settled().then(() => filmList?.querySelector<HTMLButtonElement>(`[data-slide="${CSS.escape(target.id)}"]`)?.focus()); }
			return;
		}
		if ((event.key === 'Delete' || event.key === 'Backspace') && editable) { event.preventDefault(); attempt(() => remove(slide.id), $_('office.slides.remove_failed')); return; }
		if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) { event.preventDefault(); slideMenuId = slide.id; slideMenuAnchor = event.currentTarget as HTMLElement; slideMenuOpen = true; }
	}
	function openSlideMenu(event: MouseEvent, id: string) {
		event.preventDefault();
		select(id);
		slideMenuId = id;
		slideMenuAnchor = event.currentTarget as HTMLElement;
		slideMenuOpen = true;
	}
	/** Somebody can undo a slide another person has already written on, so everybody can bring it back. */
	const gone = $derived(active && slideMenuOpen && slides.length ? removedSlides(active.data) : []);
	function bringBack(id: string) {
		if (!active || !editable) return;
		const session = active;
		session.doc.transact(() => restoreSlide(session.data, id), session.origin);
		select(id);
	}
	const slideMenuItems = $derived.by((): MenuEntry[] => {
		const slide = slides.find((s) => s.id === slideMenuId);
		if (!slide) return [];
		const index = slides.indexOf(slide);
		return [
			{ id: 'new', label: $_('office.slides.new_slide'), icon: 'plus', shortcut: 'Ctrl M', disabled: !editable, onSelect: () => attempt(() => newSlide(false, slide), $_('office.slides.add_slide_failed')) },
			{ id: 'duplicate', label: $_('office.slides.duplicate'), icon: 'copy', shortcut: 'Ctrl Shift D', disabled: !editable, onSelect: () => attempt(() => newSlide(true, slide), $_('office.slides.duplicate_failed')) },
			{ id: 'up', label: $_('office.slides.up'), icon: 'chevUp', shortcut: 'Ctrl ↑', disabled: !editable || index === 0, onSelect: () => attempt(() => move(-1, slide.id), $_('office.slides.move_failed')) },
			{ id: 'down', label: $_('office.slides.down'), icon: 'chevDown', shortcut: 'Ctrl ↓', disabled: !editable || index === slides.length - 1, onSelect: () => attempt(() => move(1, slide.id), $_('office.slides.move_failed')) },
			{ id: 'start', label: $_('office.slides.to_start'), icon: 'chevUp', shortcut: 'Ctrl Shift ↑', disabled: !editable || index === 0, onSelect: () => attempt(() => move(-index, slide.id), $_('office.slides.move_failed')) },
			{ id: 'end', label: $_('office.slides.to_end'), icon: 'chevDown', shortcut: 'Ctrl Shift ↓', disabled: !editable || index === slides.length - 1, onSelect: () => attempt(() => move(slides.length - 1 - index, slide.id), $_('office.slides.move_failed')) },
			{ id: 'hide', label: slide.hidden ? $_('office.slides.show_it') : $_('office.slides.hide_it'), icon: slide.hidden ? 'eye' : 'eyeOff', disabled: !editable, onSelect: () => attempt(() => set('hidden', !slide.hidden, slide.id)) },
			{ id: 'sep', type: 'separator', label: '' },
			{ id: 'remove', label: $_('office.slides.remove'), icon: 'trash', danger: true, shortcut: 'Delete', disabled: !editable || slides.length <= 1, hint: slides.length <= 1 ? $_('office.slides.keep_one') : undefined, onSelect: () => attempt(() => remove(slide.id), $_('office.slides.remove_failed')) },
			...(gone.length ? [{ id: 'k-gone', type: 'kicker', label: $_('office.present.removed') } satisfies MenuEntry] : []),
			...gone.map(({ id, title }) => ({ id: `back-${id}`, label: $_('office.present.bring_back', { values: { title } }), keepCase: true, icon: 'undo', disabled: !editable, onSelect: () => bringBack(id) }) satisfies MenuEntry)
		];
	});

	function saveNote(value: string) {
		if (!scope || !active || !current) return;
		const capturedScope = scope, id = active.id, slide = current.id;
		notes = { ...notes, [slide]: value };
		noteStatus = $_('office.slides.saving');
		noteChain = noteChain.catch(() => {}).then(() => savePrivateNote(capturedScope, id, slide, value));
		void noteChain
			.then(() => { if (active?.id === id && selectedId === slide) noteStatus = $_('office.slides.saved'); })
			.catch((e) => { noteStatus = $_('office.slides.not_saved'); fail(e, $_('office.slides.note_failed')); });
	}
	async function image(file: File) {
		if (!active || !current) return;
		const session = active, id = current.id;
		const value = await (await import('./files')).rasterImage(file, importAbort.signal);
		if (active !== session || !scope?.isCurrent()) return;
		session.doc.transact(() => collection(session.data).get(id)?.set('image', value), session.origin);
	}
	async function loadFile(file: File) {
		if (!scope) return;
		// .pptx is read natively (editable slides); only .odp still goes through the optional converter service.
		if (/\.odp$/i.test(file.name)) {
			if (file.size > 12 * 1024 * 1024) throw new Said($_('office.slides.too_large', { values: { max: 12 } }));
			pendingOffice = file;
			return;
		}
		if (file.name.endsWith('.wabi.json')) {
			if (file.size > 24 * 1024 * 1024) throw new Said($_('office.slides.too_large', { values: { max: 24 } }));
			const value = JSON.parse(await file.text());
			if (value.schema !== 1 || value.kind !== 'present' || typeof value.update !== 'string') throw new Said($_('office.slides.not_backup'));
			const source = new Y.Doc();
			try {
				Y.applyUpdate(source, from64(value.update));
				const data = source.getMap('data');
				validateNative(data, (long) => $_('office.limits.slide_import', { values: long }));
				await use(await createArtifact(scope, 'present', source.getText('title').toString(), (doc) => {
					const target = doc.getMap('data');
					target.set('schema', 1);
					target.set('aspect', fitRatio(data.get('aspect')));
					target.set('slides', collection(data).clone());
				}, 'native', undefined, { name: file.name, type: file.type, blob: file }));
				if (value.privateNotes && typeof value.privateNotes === 'object' && active) {
					for (const [id, text] of Object.entries(value.privateNotes)) if (typeof text === 'string' && readSlides(active.data).some((s) => s.id === id)) await savePrivateNote(scope, active.id, id, text);
					notes = await readPrivateNotes(scope, active.id);
					select(selectedId);
				}
			} finally { source.destroy(); }
			return;
		}
		importAbort.abort();
		importAbort = new AbortController();
		importing = true;
		const sourceScope = scope;
		const signal = importAbort.signal;
		const result = await (await import('./files')).importSlides(file, signal, (step) => { if (!disposed && sourceScope?.isCurrent()) progress = $_(step.key, { values: step.values }); }, slideName);
		if (disposed || !sourceScope?.isCurrent() || signal.aborted) return;
		proposed = { title: file.name, ...result, source: file };
		previewOpen = true;
	}
	async function convertedOffice(pdf: File, original: File) {
		const sourceScope = scope;
		importAbort.abort();
		importAbort = new AbortController();
		const signal = importAbort.signal;
		const result = await (await import('./files')).importSlides(pdf, signal, (step) => { if (!disposed && sourceScope?.isCurrent()) progress = $_(step.key, { values: step.values }); }, slideName);
		if (disposed || !sourceScope?.isCurrent() || signal.aborted) return;
		proposed = { title: original.name, ...result, source: original };
		pendingOffice = null;
		previewOpen = true;
	}
	async function confirmImport() {
		if (!scope || !proposed) return;
		const value = proposed;
		await use(await createArtifact(scope, 'present', value.title, (doc) => {
			const root = doc.getMap('data');
			root.set('schema', 1);
			root.set('aspect', fitRatio(value.aspect));
			root.set('slides', new Y.Map());
			for (const slide of value.slides) addSlide(root, slide);
		}, 'native', undefined, value.source ? { name: value.source.name, type: value.source.type, blob: value.source } : undefined));
		previewOpen = false;
		proposed = null;
	}
	function cancelImport() {
		if (busy) return;
		previewOpen = false;
		proposed = null;
	}
	function moveProposed(index: number, direction: number) {
		if (!proposed) return;
		const item = proposed.slides.splice(index, 1)[0];
		proposed.slides.splice(index + direction, 0, item);
	}
	function previewSource(source: { title: string; content: string }) {
		const generated = fromMarkdown(source.content, source.title, slideName);
		proposed = {
			title: source.title,
			aspect: 16 / 9,
			slides: generated.map((s) => ({ ...s, image: null })),
			warnings: [{ key: 'office.slides.from_text' }, { key: 'office.slides.from_text_look' }]
		};
		previewOpen = true;
	}

	// ---------- Present: the local show in center stage ----------
	function startShow(from: 'first' | 'current' = 'first') {
		if (!active) return;
		const pinned = audienceSlides(active.data);
		if (!pinned.length) throw new Said($_('office.present.none_visible'));
		const at = from === 'current' ? Math.max(0, pinned.findIndex((s) => s.id === current?.id)) : 0;
		show = { slides: pinned, index: at, blank: false, white: false, aspect };
		digits = '';
		mode = 'present';
		wake();
		void settled().then(() => showStage?.focus());
	}
	async function endShow() {
		if (mode !== 'present') return;
		const at = shown;
		if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
		mode = 'edit';
		if (at && slides.some((s) => s.id === at.id)) select(at.id);
	}
	/** Any move comes back from a black or white screen, as in PowerPoint. */
	function go(index: number) {
		show.index = Math.max(0, Math.min(show.slides.length - 1, index));
		show.blank = false;
		show.white = false;
		digits = '';
	}
	async function toggleFullscreen() {
		try {
			if (document.fullscreenElement) await document.exitFullscreen();
			else await showStage?.requestFullscreen();
		} catch {
			fail(new Said($_('office.slides.no_fullscreen')), '');
		}
	}
	/** In fullscreen the transport fades after 2s without pointer movement. */
	function wake() {
		idle = false;
		if (idleTimer) clearTimeout(idleTimer);
		idleTimer = setTimeout(() => { idle = true; }, 2000);
	}
	function showKeys(event: KeyboardEvent) {
		if (mode !== 'present' || previewOpen || startOpen || pendingOffice) return;
		const target = event.target as HTMLElement | null;
		if (target?.closest('input, textarea, select, [contenteditable="true"], [role="menu"], dialog')) return;
		const onButton = target instanceof HTMLButtonElement;
		const key = event.key, plain = !event.ctrlKey && !event.metaKey && !event.altKey;
		if (/^[0-9]$/.test(key) && plain) { event.preventDefault(); digits = (digits + key).slice(0, 4); }
		else if (key === 'Enter' && plain && !onButton) { event.preventDefault(); if (digits) go(Number(digits) - 1); else go(show.index + 1); }
		else if (key === 'Backspace' && plain && digits) { event.preventDefault(); digits = digits.slice(0, -1); }
		else if (key === 'Escape' && digits) { event.preventDefault(); digits = ''; }
		else if (['ArrowRight', 'ArrowDown', 'PageDown'].includes(key) || (key === ' ' && !onButton) || ((key === 'n' || key === 'N') && plain)) { event.preventDefault(); go(show.index + 1); }
		else if (['ArrowLeft', 'ArrowUp', 'PageUp', 'Backspace'].includes(key) || ((key === 'p' || key === 'P') && plain)) { event.preventDefault(); go(show.index - 1); }
		else if (key === 'Home') { event.preventDefault(); go(0); }
		else if (key === 'End') { event.preventDefault(); go(show.slides.length - 1); }
		else if ((key === 'b' || key === 'B' || key === '.') && !event.ctrlKey && !event.metaKey) { event.preventDefault(); show.white = false; show.blank = !show.blank; }
		else if ((key === 'w' || key === 'W' || key === ',') && plain) { event.preventDefault(); show.blank = false; show.white = !show.white; }
		else if ((key === 'f' || key === 'F') && !event.ctrlKey && !event.metaKey) { event.preventDefault(); void toggleFullscreen(); }
		else if (key === 'Escape' && !document.fullscreenElement) { event.preventDefault(); void endShow(); }
	}
	/** Slide keys while the slide itself has focus; the designer handles its own first (arrows on an object), so only what it left alone gets here. */
	function editKeys(event: KeyboardEvent) {
		if (mode !== 'edit' || event.defaultPrevented || !current || previewOpen || startOpen || pendingOffice) return;
		const target = event.target as HTMLElement | null;
		if (!target?.closest('.designer-stage') || target.closest('input, textarea, select, [contenteditable="true"]')) return;
		slideShortcut(event, current.id);
	}
	function windowKeys(event: KeyboardEvent) {
		if (mode === 'present' && !onScreen(showStage)) return;
		showKeys(event);
		editKeys(event);
	}

	// ---------- Present to channel ----------
	function prepareStartRoom() {
		if (!active || !active.scope.isCurrent()) throw new Said($_('office.present.other_account'));
		startPreview = audienceSlides(active.data);
		if (!startPreview.length) throw new Said($_('office.present.none_visible'));
		// Known here already: nothing has to go to the server to hear it.
		if (startPreview.length > MOST_PRESENTED) throw new Said($_('office.present.too_many', { values: { count: startPreview.length, max: MOST_PRESENTED } }));
		startAspect = aspect;
		channelId = '';
		uploaded = false;
		startOpen = true;
	}
	async function startRoom() {
		if (!scope || !active) return;
		const session = active, targetChannel = channelId, approved = editionFingerprint(startPreview, startAspect);
		if (approved !== editionFingerprint(audienceSlides(session.data), aspect)) throw new Said($_('office.present.changed'));
		const valid = () => !disposed && active === session && session.scope.isCurrent();
		await session.flush();
		if (!valid()) return;
		const long = await obstacle();
		if (!valid()) return;
		if (long) throw new Said(long);
		await session.publish(session.record.meta?.mode || 'snapshot');
		if (!valid()) return;
		uploaded = true;
		if (approved !== editionFingerprint(audienceSlides(session.data), Number(session.data.get('aspect') || 16 / 9))) throw new Said($_('office.present.changed'));
		const begin = () => request<AudienceState>(session.scope, '/presentations', { id: askedStart(session.scope.scopeId, session.id, targetChannel, approved), artifactId: session.id, channelId: targetChannel || null, sourceSequence: session.record.meta!.sequence }).catch((e) => {
			if (!(e instanceof WorkspaceError)) throw e;
			console.error('[office] present', e.status, e.message);
			throw new Said($_(e.status === 403 && targetChannel ? 'office.present.not_there' : serverWords(e), { values: { file: $_('office.trouble.present') } }));
		});
		let state = await begin();
		// The one from before is over by now, or somebody else has its slides.
		if (state.ended || !state.canControl) { forgetStart(session.scope.scopeId, session.id); state = await begin(); }
		// It waited for its presenter and paused. Pressing Start again is the sign to go on; if that gets lost too, the page there asks.
		if (state.controllerLost) await request(session.scope, `/presentations/${state.id}?edition=${encodeURIComponent(state.edition)}`, { action: 'resume', generation: state.generation, sequence: state.sequence }).catch((e) => console.error('[office] present', e));
		if (!valid()) return;
		roomId = state.id;
		await session.rememberPresentation(state.id);
		forgetStart(session.scope.scopeId, session.id);
		if (!valid()) return;
		startOpen = false;
		openWorkspace('audience', { sessionId: state.id });
	}
	async function copyRoomLink() {
		if (!active || !roomId) return;
		await navigator.clipboard.writeText(presentationLink(active.scope.server, roomId));
		toast($_('office.slides.link_copied'), { tone: 'info', timeout: 6000 });
	}

	// ---------- Exports (⋯ Export) ----------
	async function exportPptx() {
		const session = active;
		if (!session) return;
		const title = session.title, visible = audienceSlides(session.data), ratio = aspect;
		const files = await import('./files');
		if (disposed || active !== session || !session.scope.isCurrent()) return;
		await files.exportPptx(title, visible, ratio);
		toast($_('office.slides.pptx_done'), { tone: 'info', timeout: 7000 });
	}
	async function printPdf() {
		const session = active;
		if (!session) return;
		const title = session.title, visible = audienceSlides(session.data), ratio = aspect;
		const files = await import('./files');
		if (disposed || active !== session || !session.scope.isCurrent()) return;
		files.printAudience(title, visible, ratio);
	}
	function exportPrivate() {
		if (!active) return;
		const data = JSON.parse(active.recovery());
		data.privateNotes = notes;
		download(`${active.title}.private.wabi.json`, JSON.stringify(data, null, 2));
		toast($_('office.slides.notes_done'), { tone: 'info', timeout: 7000 });
	}
	const exports = $derived.by((): MenuEntry[] => [
		{ id: 'pptx', label: $_('office.slides.pptx'), icon: 'download', hint: $_('office.slides.pptx_hint'), onSelect: () => void run(exportPptx, $_('office.slides.pptx_failed'), $_('office.slides.pptx_busy')) },
		// It prints from a window of its own, and the app on a phone has only one.
		...(isMobileTauri() ? [] : [{ id: 'pdf', label: $_('office.slides.pdf'), icon: 'download', hint: $_('office.slides.pdf_hint'), onSelect: () => void run(printPdf, $_('office.slides.print_failed')) } satisfies MenuEntry]),
		{ id: 'notes', label: $_('office.slides.notes_file'), icon: 'download', hint: $_('office.slides.notes_hint'), onSelect: () => attempt(exportPrivate, $_('office.slides.notes_failed')) }
	]);

	// ---------- Row A ----------
	const modes = $derived<OfficeHeaderModes>({
		label: $_('office.slides.mode'),
		options: [{ value: 'edit', label: $_('office.slides.edit') }, { value: 'present', label: $_('office.slides.present') }],
		value: mode,
		onchange: (value: string) => { if (value === 'present') attempt(() => startShow('first'), $_('office.slides.show_failed')); else void endShow(); }
	});
	const waysToPresent = $derived.by((): MenuEntry[] => { tick; return [
		{ id: 'local', label: $_('office.slides.here_only'), icon: 'play', hint: $_('office.slides.here_only_hint'), onSelect: () => attempt(() => startShow('first'), $_('office.slides.show_failed')) },
		{ id: 'here', label: $_('office.slides.from_here'), icon: 'present', disabled: !current || current.hidden, onSelect: () => attempt(() => startShow('current'), $_('office.slides.show_failed')) },
		// Whoever may only read or comment can't show it to others.
		...(['viewer', 'commenter'].includes(active?.record.meta?.role ?? '') ? [] : [{ id: 'channel', label: $_('office.present.to_channel'), icon: 'users', hint: $_('office.present.to_channel_hint'), disabled: busy, onSelect: () => attempt(prepareStartRoom, $_('office.present.start_failed')) } satisfies MenuEntry]),
		...(roomId
			? [
					{ id: 'k-room', type: 'kicker', label: $_('office.slides.room_kicker') } satisfies MenuEntry,
					{ id: 'room', label: $_('office.slides.room_open'), icon: 'externalLink', onSelect: () => openWorkspace('audience', { sessionId: roomId }) } satisfies MenuEntry,
					{ id: 'room-link', label: $_('office.slides.room_link'), icon: 'link', onSelect: () => void run(copyRoomLink, $_('office.slides.link_failed')) } satisfies MenuEntry,
					{ id: 'room-update', label: $_('office.slides.room_update'), icon: 'upload', hint: $_('office.slides.room_update_hint'), disabled: busy, onSelect: () => void presented?.prepare() } satisfies MenuEntry
				]
			: [])
	]; });
	const presentActions = $derived.by((): StageHeaderAction[] => [{
		id: 'present',
		label: $_('office.slides.present'),
		icon: 'play',
		variant: 'primary',
		// A phone has no room for the split: Present plays; the other ways are first in ⋯.
		iconOnly: $isMobile,
		disabled: !visibleCount,
		onSelect: () => { if (mode === 'present') void toggleFullscreen(); else attempt(() => startShow('first'), $_('office.slides.show_failed')); },
		menu: { label: $_('office.slides.ways'), onSelect: (anchor) => { presentAnchor = anchor; presentOpen = !presentOpen; } }
	}]);
	// Row A keeps the title readable: on a narrow stage (a pinned panel, a laptop) the mode
	// segment steps into ⋯ as radio rows; on a phone the ways to present come first there too.
	const rowAModes = $derived(stageWidth >= ROW_A_ROOM || $isMobile ? modes : null);
	const phoneTools = $derived.by((): MenuEntry[] => [
		...($isMobile ? [{ id: 'k-present', type: 'kicker', label: $_('office.slides.present') } satisfies MenuEntry, ...waysToPresent.filter((item) => item.id !== 'local'), { id: 'sep-present', type: 'separator', label: '' } satisfies MenuEntry] : []),
		...(!rowAModes
			? [
					{ id: 'k-mode', type: 'kicker', label: modes.label } satisfies MenuEntry,
					...modes.options.map((option) => ({ id: `mode-${option.value}`, label: option.label, role: 'menuitemradio', checked: modes.value === option.value, onSelect: () => modes.onchange(option.value) }) satisfies MenuEntry),
					{ id: 'sep-mode', type: 'separator', label: '' } satisfies MenuEntry
				]
			: [])
	]);

	onMount(() => {
		let unsubscribe = () => {};
		unregisterNotes = registerWorkspaceDisposer('present', () => noteChain);
		const onFullscreen = () => { fullscreen = !!document.fullscreenElement && document.fullscreenElement === showStage; };
		document.addEventListener('fullscreenchange', onFullscreen);
		void run(async () => {
			scope = await captureScope();
			unsubscribe = targets.subscribe((value) => {
				if (value.present && value.present !== previous) {
					previous = value.present;
					const target = value.present;
					if (target.id) void run(() => open(target.id!, target.anchor), $_('office.slides.open_failed'));
					else if (target.source) previewSource(target.source);
				}
			});
		}, $_('office.slides.tool_failed'));
		return () => { unsubscribe(); document.removeEventListener('fullscreenchange', onFullscreen); };
	});
	onDestroy(() => {
		disposed = true;
		epoch++;
		stop();
		unregisterNotes();
		importAbort.abort();
		if (idleTimer) clearTimeout(idleTimer);
		if (active) void active.close();
	});
</script>

<svelte:window onkeydown={windowKeys} />

{#snippet failure()}
	{#if error}
		<Notice class="present-notice" title={error} text={active ? $_('office.slides.still_here') : $_('office.slides.nothing_changed')} error={errorDetail} ondismiss={() => (error = '')} dismissLabel={$_('common.dismiss')} />
	{/if}
	{#if busy && progress}
		<Notice class="present-notice" tone="info" title={progress} text={importing ? $_('office.slides.reading_local') : $_('office.slides.moment')}>
			{#snippet actions()}
				{#if importing}<button type="button" class="w-btn w-btn--sm" onclick={() => importAbort.abort()}>{$_('office.slides.cancel_import')}</button>{/if}
			{/snippet}
		</Notice>
	{/if}
{/snippet}

{#snippet room(field: 'title' | 'body')}
	{@const over = near && current ? tooMany(current[field], LIMITS[field], counts) : 0}
	{#if over}<span class="present-hint" role="status">{$_('office.limits.here', { values: { over } })}</span>
	{:else if full === field}<span class="present-hint" role="status" use:reveal>{$_('office.limits.full', { values: { max: LIMITS[field] } })}</span>{/if}
{/snippet}

{#snippet slideFields()}
	{#if current}
		<label class="present-field">
			<span class="w-label">{$_('office.slides.layout')}</span>
			<span class="w-field">
				<select aria-label={$_('office.slides.slide_layout')} disabled={!editable} value={current.layout} onchange={(event) => attempt(() => set('layout', event.currentTarget.value))}>
					<option value="title">{$_('office.slides.title')}</option><option value="text">{$_('office.slides.text')}</option><option value="split">{$_('office.slides.split')}</option><option value="image">{$_('office.slides.full_image')}</option><option value="quote">{$_('office.slides.quote')}</option>
					{#if current.design}<option value="canvas">{$_('office.slides.canvas')}</option>{/if}
				</select>
			</span>
		</label>
		{#if current.layout !== 'canvas'}
			<label class="present-field">
				<span class="w-label">{$_('office.slides.title')}</span>
				<input class="w-field" aria-label={$_('office.slides.slide_title')} value={current.title} disabled={!editable} oninput={(event) => write(event as unknown as Parameters<typeof write>[0], 'title')} oncompositionend={(event) => write({ currentTarget: event.currentTarget }, 'title')} />
				{@render room('title')}
			</label>
			<label class="present-field">
				<span class="w-label">{$_('office.slides.text')}</span>
				<textarea class="w-field present-area" aria-label={$_('office.slides.slide_text')} value={current.body} disabled={!editable} oninput={(event) => write(event as unknown as Parameters<typeof write>[0], 'body')} oncompositionend={(event) => write({ currentTarget: event.currentTarget }, 'body')}></textarea>
				{@render room('body')}
			</label>
			<div class="present-field">
				<span class="w-label" id="present-image-label">{$_('office.slides.image')}</span>
				<div class="present-row" role="group" aria-labelledby="present-image-label">
					<button type="button" class="w-btn w-btn--sm" disabled={!editable || busy} onclick={() => imageInput?.click()}><Icon name="image" size={16} />{current.image ? $_('office.slides.image_replace') : $_('office.slides.image_add')}</button>
					{#if current.image}<button type="button" class="w-btn w-btn--quiet w-btn--sm" disabled={!editable} onclick={() => attempt(() => set('image', null))}>{$_('office.slides.image_remove')}</button>{/if}
				</div>
			</div>
		{:else}
			<p class="present-hint present-hint--lead">{$_('office.slides.canvas_fields')}</p>
		{/if}
	{/if}
{/snippet}

{#snippet slideFooter()}
	{#if current}
		<section class="present-inspector__group" aria-label={$_('office.slides.audience')}>
			<div class="present-switch">
				<span class="present-switch__label" id="present-visible-label">{$_('office.slides.visible')}</span>
				<Switch labelledby="present-visible-label" describedby="present-visible-hint" checked={!current.hidden} disabled={!editable} onchange={(on) => attempt(() => set('hidden', !on))} />
			</div>
			<p class="present-hint" id="present-visible-hint">{$_('office.slides.visible_hint')}</p>
		</section>
		<section class="present-inspector__group" aria-labelledby="present-deck-kicker">
			<h3 class="w-kicker present-inspector__kicker" id="present-deck-kicker">{$_('office.slides.all_slides')}</h3>
			<Segmented
				label={$_('office.slides.ratio')}
				value={ratioKey}
				disabled={!editable}
				options={[...RATIOS.map((item) => ({ value: item.value, label: item.value === '1:1' ? $_('office.slides.square') : item.value })), ...(ratioKey === 'own' ? [{ value: 'own', label: $_('office.present.own_ratio') }] : [])]}
				onchange={(value) => attempt(() => { const session = active!, ratio = RATIOS.find((item) => item.value === value)?.ratio; if (ratio) session.doc.transact(() => session.data.set('aspect', ratio), session.origin); })}
			/>
		</section>
	{/if}
{/snippet}

{#snippet speakerNotes()}
	<section class="present-notes" aria-labelledby="present-notes-title">
		<div class="present-notes__head">
			<h3 class="w-kicker present-notes__title" id="present-notes-title">{$_('office.slides.notes')}</h3>
			<span class="w-tag present-notes__scope" title={$_('office.slides.notes_where')}>{$_('office.slides.private_device')}</span>
			<span class="present-notes__status" role="status">{noteStatus}</span>
		</div>
		<textarea class="present-notes__field" aria-label={$_('office.slides.notes_field')} placeholder={$_('office.slides.notes_placeholder')} bind:value={note} maxlength="32000" oninput={(event) => saveNote(event.currentTarget.value)}></textarea>
	</section>
{/snippet}

{#if scope && pendingOffice}
	<OfficeConversion {scope} file={pendingOffice} onconverted={convertedOffice} oncancel={() => { importAbort.abort(); pendingOffice = null; }} />
{/if}

{#if scope && active}
	{#key active.id}
		<ArtifactShell
			session={active}
			selectionAnchor={current ? (selectedObject ? objectAnchor(current.id, selectedObject, '') : slideAnchor(current.id, current.title)) : null}
			onlibrary={() => void run(library, $_('office.slides.close_failed'))}
			modes={rowAModes}
			{exports}
			actions={presentActions}
			tools={phoneTools}
			beforeshare={obstacle}
			{cause}
		>
			<div class="present" data-mode={mode} bind:clientWidth={stageWidth}>
				{@render failure()}
				{#if roomId && mode === 'edit'}
					<div class="present-live" role="status">
						<span class="w-dot w-dot--online" aria-hidden="true"></span>
						<span class="present-live__text">{$_('office.slides.room_strip')}</span>
						<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={() => openWorkspace('audience', { sessionId: roomId })}>{$_('office.slides.room_open')}</button>
						<button type="button" class="w-btn w-btn--quiet w-btn--sm" disabled={busy} onclick={() => void presented?.prepare()}>{$_('office.slides.room_update')}</button>
					</div>
				{/if}
				{#if mode === 'present'}
					<div class="present-show" class:present-show--notes={notesOpen}>
						<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
						<div class="present-show__stage" class:present-show__stage--idle={fullscreen && idle} bind:this={showStage} tabindex="-1" role="region" aria-label={$_('office.slides.show_label')} onpointermove={wake}>
							<div class="present-show__fit">
								<div class="present-show__frame" style:--present-ratio={show.aspect}>
									<AudienceSlideView slide={shown} aspect={show.aspect} blank={show.blank} />
									{#if show.white}<div class="present-show__white" aria-hidden="true"></div>{/if}
								</div>
							</div>
							<div class="w-tool present-transport" role="toolbar" aria-label={$_('office.slides.controls')}>
								<Tooltip text={$_('audience_ws.previous')} shortcut="←" placement="top"><button type="button" class="w-ibtn" aria-label={$_('audience_ws.previous')} disabled={show.index <= 0} onclick={() => go(show.index - 1)}><Icon name="chevLeft" /></button></Tooltip>
								<span class="present-transport__count">{show.index + 1} / {show.slides.length}</span>
								<Tooltip text={$_('audience_ws.next_slide')} shortcut="→" placement="top"><button type="button" class="w-ibtn" aria-label={$_('audience_ws.next_slide')} disabled={show.index >= show.slides.length - 1} onclick={() => go(show.index + 1)}><Icon name="chevRight" /></button></Tooltip>
								<span class="w-tool__sep" aria-hidden="true"></span>
								<Tooltip text={$_('office.slides.blank')} shortcut="B" placement="top"><button type="button" class="w-ibtn" aria-label={$_('office.slides.blank')} aria-pressed={show.blank} onclick={() => (show.blank = !show.blank)}><Icon name="eyeOff" /></button></Tooltip>
								{#if !fullscreen}
									<Tooltip text={$_('office.slides.notes_here')} placement="top"><button type="button" class="w-ibtn" aria-label={$_('office.slides.notes')} aria-pressed={notesOpen} onclick={() => (notesOpen = !notesOpen)}><Icon name="note" /></button></Tooltip>
								{/if}
								<Tooltip text={fullscreen ? $_('audience_ws.exit_fullscreen') : $_('audience_ws.fullscreen')} shortcut="F" placement="top"><button type="button" class="w-ibtn" aria-label={fullscreen ? $_('audience_ws.exit_fullscreen') : $_('audience_ws.fullscreen')} onclick={() => void toggleFullscreen()}><Icon name={fullscreen ? 'collapse' : 'expand'} /></button></Tooltip>
								<span class="w-tool__sep" aria-hidden="true"></span>
								<button type="button" class="w-btn w-btn--sm present-transport__end" onclick={() => void endShow()}>{$_('office.slides.end')}<kbd class="w-kbd">Esc</kbd></button>
							</div>
						</div>
						{#if notesOpen && !fullscreen}
							{@const upcoming = show.slides[show.index + 1]}
							<aside class="present-show__notes" aria-label={$_('office.slides.notes')}>
								<div class="present-notes__head">
									<h3 class="w-kicker present-notes__title">{$_('office.slides.notes')}</h3>
									<span class="w-tag present-notes__scope" title={$_('office.slides.notes_screen')}>{$_('office.slides.private_screen')}</span>
								</div>
								<p class="present-show__note" class:present-show__note--empty={!shown || !notes[shown.id]}>{shown && notes[shown.id] ? notes[shown.id] : $_('office.slides.no_notes')}</p>
								{#if upcoming}
									<h3 class="w-kicker present-notes__title">{$_('office.slides.next')}</h3>
									<div class="present-show__next" aria-hidden="true"><AudienceSlideView slide={upcoming} aspect={show.aspect} /></div>
									<p class="present-show__next-title">{upcoming.title || $_('audience_ws.untitled')}</p>
								{:else}
									<p class="present-show__note present-show__note--empty">{$_('office.slides.last')}</p>
								{/if}
							</aside>
						{/if}
						<p class="sr-only" aria-live="polite">{digits ? $_('office.slides.go_to', { values: { number: digits } }) : show.blank ? $_('office.slides.is_black') : show.white ? $_('office.slides.is_white') : `${$_('office.slides.of', { values: { number: show.index + 1, count: show.slides.length } })}${shown?.title ? `: ${shown.title}` : ''}`}</p>
					</div>
				{:else}
					<div class="present-edit">
						<aside class="present-film" aria-label={$_('office.slides.slides')}>
							<ol class="present-film__list" bind:this={filmList}>
								{#each slides as slide, index (slide.id)}
									<li class="present-film__item" class:present-film__item--hidden={slide.hidden} class:present-film__item--current={slide.id === current?.id}>
										<span class="present-film__num" aria-hidden="true">{index + 1}</span>
										<div class="present-film__card" class:present-film__card--current={slide.id === current?.id}>
											<span class="present-film__frame" aria-hidden="true"><AudienceSlideView {slide} {aspect} /></span>
											{#if slide.hidden}<span class="present-film__flag" aria-hidden="true"><Icon name="eyeOff" size={14} /></span>{/if}
											<button
												type="button"
												class="present-film__hit"
												data-slide={slide.id}
												aria-label={$_(slide.hidden ? 'office.slides.film_hidden' : 'office.slides.film', { values: { number: index + 1, title: slide.title || $_('audience_ws.untitled') } })}
												aria-current={slide.id === current?.id ? 'true' : undefined}
												aria-keyshortcuts="ArrowUp ArrowDown Alt+ArrowUp Alt+ArrowDown Control+ArrowUp Control+ArrowDown Control+Shift+ArrowUp Control+Shift+ArrowDown Control+M Control+Shift+D Delete"
												tabindex={slide.id === current?.id ? 0 : -1}
												onclick={() => select(slide.id)}
												oncontextmenu={(event) => openSlideMenu(event, slide.id)}
												onkeydown={(event) => filmKeys(event, slide, index)}
											></button>
										</div>
									</li>
								{/each}
							</ol>
							<button type="button" class="w-btn w-btn--quiet w-btn--sm present-film__add" disabled={!editable} onclick={() => attempt(() => newSlide(), $_('office.slides.add_slide_failed'))}><Icon name="plus" size={16} />{$_('office.slides.add_slide')}</button>
						</aside>
						{#if current}
							<NativeSlideDesigner
								session={active}
								slide={current}
								{aspect}
								selectedObjectId={selectedObject}
								onselect={(id) => (selectedObject = id)}
								onerror={fail}
								{slideFields}
								{slideFooter}
								below={speakerNotes}
							/>
						{/if}
					</div>
				{/if}
			</div>
			<input class="workspace-file-input" type="file" accept="image/png,image/jpeg,image/webp" bind:this={imageInput} onchange={(event) => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (file) void run(() => image(file), $_('office.slides.image_failed'), $_('office.slides.image_busy')); }} />
		</ArtifactShell>
		<Menu label={$_('office.slides.ways')} anchor={presentAnchor} bind:open={presentOpen} items={waysToPresent} align="end" heading={liveTitle} />
		<Menu label={$_('office.slides.slide_actions')} anchor={slideMenuAnchor} bind:open={slideMenuOpen} items={slideMenuItems} heading={slides.find((s) => s.id === slideMenuId)?.title || $_('office.slides.slide')} />
		{#if roomId}<PresentedVersion bind:this={presented} session={active} {roomId} onerror={fail} />{/if}
	{/key}
{:else if scope}
	<section class="wabi-workspace present-home">
		{@render failure()}
		<ArtifactLibrary {scope} kind="present" label={$_('places.present')} onopen={(id) => void run(() => open(id), $_('office.slides.open_failed'))} onnew={() => void run(create, $_('office.slides.create_failed'))} onimport={(file) => void run(() => loadFile(file), $_('office.slides.read_failed'), $_('office.slides.reading'))} accept=".pdf,.png,.jpg,.jpeg,.webp,.pptx,.odp,.wabi.json" />
	</section>
{:else}
	<section class="wabi-workspace present-home">{@render failure()}</section>
{/if}

<BaseModal closeLabel={$_('common.close')} isOpen={previewOpen} onClose={cancelImport} size="lg" padded title={$_('office.slides.new_title')} note={$_('office.slides.new_note')}>
	<div class="present-dialog">
		{#if error && previewOpen}<Notice title={error} text={$_('office.slides.nothing_created')} error={errorDetail} />{/if}
		{#if proposed}
			<label class="present-field">
				<span class="w-label">{$_('office.slides.name')}</span>
				<input class="w-field" aria-label={$_('office.slides.name_field')} bind:value={proposed.title} maxlength="200" disabled={busy} />
			</label>
			<p class="present-dialog__truth">{$_('office.slides.new_text', { values: { count: proposed.slides.length } })}</p>
			{#if proposed.warnings.length}
				<ul class="present-dialog__notes">
					{#each proposed.warnings as warning, index (index)}<li><Icon name="info" size={16} />{$_(warning.key, { values: warning.values })}</li>{/each}
				</ul>
			{/if}
			<ol class="present-proposal">
				{#each proposed.slides as slide, i (i)}
					<li class="present-proposal__item">
						<span class="present-proposal__thumb" aria-hidden="true"><AudienceSlideView slide={{ ...slide, id: String(i) }} aspect={proposed.aspect} /></span>
						<div class="present-proposal__fields">
							<span class="present-proposal__num">{$_('office.slides.number', { values: { number: i + 1 } })}</span>
							<input class="w-field" aria-label={$_('office.slides.new_slide_title', { values: { number: i + 1 } })} value={slide.title} oninput={(event) => writeProposed(event, slide, 'title')} oncompositionend={(event) => writeProposed(event, slide, 'title')} disabled={busy} />
							<textarea class="w-field present-area present-area--short" aria-label={$_('office.slides.new_slide_text', { values: { number: i + 1 } })} value={slide.body} oninput={(event) => writeProposed(event, slide, 'body')} oncompositionend={(event) => writeProposed(event, slide, 'body')} disabled={busy}></textarea>
						</div>
						<div class="present-proposal__actions">
							<Tooltip text={$_('office.slides.earlier')} placement="left"><button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('office.slides.earlier')} disabled={busy || i === 0} onclick={() => moveProposed(i, -1)}><Icon name="chevUp" /></button></Tooltip>
							<Tooltip text={$_('office.slides.later')} placement="left"><button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('office.slides.later')} disabled={busy || i === proposed.slides.length - 1} onclick={() => moveProposed(i, 1)}><Icon name="chevDown" /></button></Tooltip>
							<Tooltip text={$_('office.slides.drop')} placement="left"><button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('office.slides.drop')} disabled={busy || proposed.slides.length <= 1} onclick={() => proposed?.slides.splice(i, 1)}><Icon name="trash" /></button></Tooltip>
						</div>
					</li>
				{/each}
			</ol>
		{/if}
	</div>
	<div slot="footer" class="w-dialog__foot">
		<button type="button" class="w-btn w-btn--quiet" disabled={busy} onclick={cancelImport}>{$_('common.cancel')}</button>
		<button type="button" class="w-btn w-btn--primary" disabled={busy || !proposed?.slides.length} onclick={() => void run(confirmImport, $_('office.slides.create_failed'))}>{$_('office.slides.create')}</button>
	</div>
</BaseModal>

<BaseModal closeLabel={$_('common.close')} isOpen={startOpen} onClose={() => { if (!busy) startOpen = false; }} size="lg" padded title={$_('office.present.start_title')} note={liveTitle}>
	<div class="present-dialog">
		<p class="present-dialog__truth">{$_('office.present.start_text')} <strong>{$_('office.present.start_operator')}</strong></p>
		{#if error && startOpen}<Notice title={error} text={$_(uploaded ? 'office.present.only_uploaded' : 'office.present.not_shown')} error={errorDetail} />{/if}
		<label class="present-field">
			<span class="w-label">{$_('office.present.channel')}</span>
			<span class="w-field">
				<select aria-label={$_('office.present.channel')} bind:value={channelId} disabled={busy}>
					<option value="">{$_('office.present.no_channel')}</option>
					{#each $channels as channel (channel.id)}<option value={channel.id}>{channel.name}</option>{/each}
				</select>
			</span>
		</label>
		<p class="present-dialog__count">{$_('office.present.start_count', { values: { count: startPreview.length } })}</p>
		<ol class="present-thumbs" aria-label={$_('office.present.start_slides')}>
			{#each startPreview as slide, index (slide.id)}
				<li class="present-thumbs__item">
					<span class="present-thumbs__frame" aria-hidden="true"><AudienceSlideView {slide} aspect={startAspect} /></span>
					<span class="present-thumbs__caption"><span class="present-thumbs__num">{index + 1}</span>{slide.title || $_('audience_ws.untitled')}</span>
				</li>
			{/each}
		</ol>
	</div>
	<div slot="footer" class="w-dialog__foot">
		<button type="button" class="w-btn w-btn--quiet" disabled={busy} onclick={() => (startOpen = false)}>{$_('common.cancel')}</button>
		<button type="button" class="w-btn w-btn--primary" disabled={busy} onclick={() => void run(startRoom, $_('office.present.start_failed'), $_('office.present.starting'))}>{$_('office.present.start')}</button>
	</div>
</BaseModal>
