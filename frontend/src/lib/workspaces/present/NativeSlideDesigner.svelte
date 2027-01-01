<!--
	The Present designer's middle and right columns for one slide (design contract §8.8):

	- the pasteboard: the slide centred on --w-sink, sized to fit (width from the height and the
	  ratio, never a magic offset), with an $_('office.slides.add_row') tool row above canvas slides and the
	  parent's speaker notes below (`below`);
	- the 272px inspector: a Slide | Object segment. Slide holds the parent's slide fields, this
	  slide's canvas theme and layout presets, then the parent's footer (visibility, ratio). Object
	  edits the selected canvas object: position and size in percent, type, colour, fill,
	  alignment, its text or data, image fit and crop, and an Arrange menu.

	The component renders two root elements so they sit straight in the parent's grid. Canvas
	objects are moved by drag or the arrow keys (Shift: 5%), resized by the corner grip or
	Alt + arrows, removed with Delete. Edits to a slide that is not a canvas never show here:
	canvas slides draw only their objects, so the title, text and image fields stay hidden for
	them (their stored values are kept).

	Selection is a list: click, Shift/Ctrl/Cmd + click toggles, a rubber band on empty slide area
	selects what it fully encloses, Ctrl + A selects all, Tab / Shift + Tab move the selection
	with focus. Every edit to several objects (move, nudge, delete, paste, align, arrange) is one
	Yjs transaction, so one undo reverses it. Dragging snaps edges and centres to the slide and to
	other objects within 1% (Alt turns snapping off); Ctrl + arrows nudge 0.2%.
-->
<script lang="ts" module>
	/** Copied slide objects, shared by every slide and deck in this window (objects are not text, so they stay in the app). */
	const objectClipboard: { object: Omit<SceneObject, 'id' | 'z'> | null; group: Omit<SceneObject, 'id' | 'z'>[] } = { object: null, group: [] };
</script>

<script lang="ts">
	import { onDestroy, tick as settle, untrack, type Snippet } from 'svelte';
	import { _ } from '$lib/i18n';
	import { Said } from '../serverWords';
	import AudienceSlideView from '../AudienceSlide.svelte';
	import type { ArtifactSession } from '../session';
	import type { DeckSlide } from './model';
	import { scenePalette, type SceneObject, type SceneKind, type SceneTheme } from '../scene';
	import { readDesign, presetDesign, setDesign, addSceneObject, patchSceneObject, patchSceneObjects, removeSceneObject, removeSceneObjects, addSceneObjects, setSceneTheme, SEEDS, type ScenePreset, type Seeds } from './nativeScene';
	import { boundsOf, clampShift, dragShift, type Box } from './snap';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Menu from '$lib/components/ui/Menu.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import Tooltip from '$lib/components/ui/Tooltip.svelte';
	import type { IconName } from '$lib/components/ui/icons';
	import type { MenuEntry } from '$lib/components/context-menu/ContextMenu.svelte';

	interface Props {
		session: ArtifactSession;
		slide: DeckSlide;
		aspect: number;
		selectedObjectId?: string | null;
		onselect?: (id: string | null) => void;
		/** Our own sentences show; anything else is logged and `cause` stands in. */
		onerror?: (error: unknown, cause: string) => void;
		/** Slide fields from the deck (layout, title, text, image). */
		slideFields: Snippet;
		/** Deck-level fields after the canvas section (visibility, ratio). */
		slideFooter: Snippet;
		/** Under the slide on the pasteboard (the private speaker notes). */
		below?: Snippet;
	}
	let { session, slide, aspect, selectedObjectId = null, onselect = () => {}, onerror = () => {}, slideFields, slideFooter, below }: Props = $props();

	let tick = $state(0), ids = $state<string[]>([]), busy = $state(false), preset = $state<ScenePreset>('body');
	let tab = $state<'slide' | 'object'>('slide');
	let stage = $state<HTMLDivElement>(), imageInput = $state<HTMLInputElement>(), arrangeAnchor = $state<HTMLElement | null>(null), arrangeOpen = $state(false);
	let resizing = $state<{ id: string; w: number; h: number } | null>(null);
	let editingText = $state<string | null>(null), textEditor = $state<HTMLTextAreaElement>();
	const abort = new AbortController();
	let disposed = false;

	const design = $derived.by(() => { tick; try { return slide.layout === 'canvas' ? readDesign(session.data, slide.id) : null; } catch { return null; } });
	/** The one selected object, or '' when none or several are selected. */
	const selected = $derived(ids.length === 1 ? ids[0] : '');
	const chosen = $derived(design?.objects.find((object) => object.id === selected) || null);
	/** Every selected object, in slide (stacking) order. */
	const chosenSet = $derived(design ? design.objects.filter((object) => ids.includes(object.id)) : []);
	const multi = $derived(chosenSet.length > 1);
	const groupBounds = $derived(boundsOf(chosenSet));
	const editable = $derived.by(() => { tick; return session.editable && !session.isClosed; });
	const ratio = $derived(Number.isFinite(aspect) ? Math.max(0.5, Math.min(3, aspect)) : 16 / 9);

	$effect(() => { if (selectedObjectId && design?.objects.some((object) => object.id === selectedObjectId)) { untrack(() => { if (ids.length !== 1 || ids[0] !== selectedObjectId) ids = [selectedObjectId]; tab = 'object'; }); } });
	$effect(() => session.state.subscribe((value) => (tick = value.tick)));
	$effect(() => {
		const live = design ? ids.filter((id) => design.objects.some((object) => object.id === id)) : [];
		if (live.length !== ids.length) { ids = live; onselect(live.length === 1 ? live[0] : null); }
	});
	$effect(() => { if (editingText && (selected !== editingText || !editable)) editingText = null; });
	$effect(() => { if (!design && tab === 'object') tab = 'slide'; });
	onDestroy(() => { disposed = true; abort.abort(); });

	const KINDS = $derived<{ kind: SceneKind; label: string; icon: IconName }[]>([
		{ kind: 'text', label: $_('office.slides.add_text'), icon: 'type' },
		{ kind: 'image', label: $_('office.slides.add_image'), icon: 'image' },
		{ kind: 'rect', label: $_('office.slides.add_rect'), icon: 'shapeRect' },
		{ kind: 'ellipse', label: $_('office.slides.add_ellipse'), icon: 'shapeEllipse' },
		{ kind: 'line', label: $_('office.slides.add_line'), icon: 'shapeLine' },
		{ kind: 'table', label: $_('office.slides.add_table'), icon: 'table' },
		{ kind: 'chart', label: $_('office.slides.add_chart'), icon: 'chart' }
	]);
	const KIND_NAME = $derived<Record<SceneKind, string>>({ text: $_('office.slides.text'), image: $_('office.slides.image'), rect: $_('office.slides.rect'), ellipse: $_('office.slides.ellipse'), line: $_('office.slides.line'), table: $_('office.slides.table'), chart: $_('office.slides.chart') });
	/** What a new thing on a slide says until somebody types. */
	const seeds = $derived(Object.fromEntries(Object.keys(SEEDS).map((name) => [name, $_(`office.slides.seed_${name}`)])) as Seeds);
	const CONTENT = $derived<Partial<Record<SceneKind, { label: string; hint?: string }>>>({
		text: { label: $_('office.slides.text') },
		image: { label: $_('office.slides.describe_image'), hint: $_('office.slides.describe_hint') },
		line: { label: $_('office.slides.describe'), hint: $_('office.slides.describe_hint') },
		table: { label: $_('office.slides.table_data'), hint: $_('office.slides.table_hint') },
		chart: { label: $_('office.slides.chart_data'), hint: $_('office.slides.chart_hint') }
	});
	const PRESETS = $derived<{ value: ScenePreset; label: string }[]>([
		{ value: 'blank', label: $_('office.slides.preset_blank') },
		{ value: 'title', label: $_('office.slides.title') },
		{ value: 'body', label: $_('office.slides.preset_body') },
		{ value: 'caption', label: $_('office.slides.preset_caption') },
		{ value: 'comparison', label: $_('office.slides.preset_comparison') },
		{ value: 'grid', label: $_('office.slides.preset_grid') },
		{ value: 'table', label: $_('office.slides.table') },
		{ value: 'chart', label: $_('office.slides.chart') }
	]);

	/** Replace the selection; the parent hears about a single object only (its anchor names one). */
	function setSelection(next: string[]) {
		ids = next;
		if (next.length) tab = 'object';
		onselect(next.length === 1 ? next[0] : null);
	}
	function choose(id: string) { setSelection([id]); }
	function toggle(id: string) { setSelection(ids.includes(id) ? ids.filter((value) => value !== id) : [...ids, id]); }
	function run(fn: () => void, cause = $_('office.slides.change_failed')) {
		try { if (!session.scope.isCurrent()) throw new Said($_('office.slides.other_account')); fn(); }
		catch (e) { onerror(e, cause); }
	}
	function apply() {
		run(() => {
			if (!editable) return;
			session.doc.transact(() => setDesign(session.data, slide.id, presetDesign(preset, slide.title, slide.body, design?.theme || 'paper', seeds)), session.origin);
			ids = []; tab = 'slide'; onselect(null);
		}, $_('office.slides.layout_failed'));
	}
	function add(kind: SceneKind) { run(() => choose(addSceneObject(session, slide.id, kind, seeds)), $_('office.slides.add_failed')); }
	function patch(value: Partial<SceneObject>) { const object = chosen; if (object) run(() => patchSceneObject(session, slide.id, object.id, value)); }
	function number(field: 'x' | 'y' | 'w' | 'h' | 'fontSize' | 'cropX' | 'cropY', value: number) {
		if (!chosen || !Number.isFinite(value)) return;
		const limit = field === 'x' ? 1 - chosen.w : field === 'y' ? 1 - chosen.h : field === 'w' ? 1 - chosen.x : field === 'h' ? 1 - chosen.y : field === 'fontSize' ? 72 : 1;
		const min = field === 'w' || field === 'h' ? 0.02 : field === 'fontSize' ? 12 : 0;
		patch({ [field]: Math.max(min, Math.min(limit, value)) });
	}
	/** Position and size show as whole percent; the model keeps fractions of the slide. */
	const percent = (value: number) => Math.round(value * 1000) / 10;
	async function image(file: File) {
		if (!chosen || busy || !editable) return;
		const id = chosen.id, slideId = slide.id, captured = session;
		busy = true;
		try {
			const value = await (await import('./files')).rasterImage(file, abort.signal);
			if (disposed || session !== captured || !captured.scope.isCurrent() || slide.id !== slideId) return;
			patchSceneObject(captured, slideId, id, { image: value });
		} catch (e) { if (!disposed) onerror(e, $_('office.slides.image_failed')); }
		finally { if (!disposed) busy = false; }
	}
	async function finishCrop() {
		if (!chosen || busy || !editable) return;
		const object = { ...chosen }, id = slide.id, captured = session, shape = aspect;
		busy = true;
		try {
			const image = await (await import('./finalizeCrop')).finalizeCrop(object, shape, abort.signal);
			if (disposed || session !== captured || !captured.scope.isCurrent() || slide.id !== id) return;
			const latest = readDesign(captured.data, id)?.objects.find((item) => item.id === object.id);
			if (!latest || JSON.stringify(latest) !== JSON.stringify(object)) throw new Said($_('office.slides.crop_changed'));
			patchSceneObject(captured, id, object.id, { image, fit: 'contain', cropX: 0.5, cropY: 0.5 });
		} catch (e) { if (!disposed) onerror(e, $_('office.slides.crop_failed')); }
		finally { if (!disposed) busy = false; }
	}

	const strip = (object: SceneObject) => { const { id: _id, z: _z, ...rest } = object; return rest; };
	/** Keys on the stage (a handle or the stage itself has focus). Arrows move the selection (Shift: 5%, Ctrl: 0.2%), Alt + arrows resize it, Delete removes it. */
	function keys(event: KeyboardEvent) {
		if ((event.target as HTMLElement).closest('textarea')) return;
		const mod = event.ctrlKey || event.metaKey, lower = event.key.toLowerCase();
		if (mod && !event.altKey && !event.shiftKey && lower === 'a') { event.preventDefault(); if (design?.objects.length) setSelection(design.objects.map((o) => o.id)); return; }
		const group = chosenSet;
		if (event.key === 'Escape' && group.length) { event.preventDefault(); setSelection([]); stage?.focus(); return; }
		// Paste works with nothing selected (after a cut, say).
		if (mod && !event.altKey && !event.shiftKey && lower === 'v' && editable) { event.preventDefault(); if (objectClipboard.group.length) pasteItems(objectClipboard.group); else pasteObject(objectClipboard.object); return; }
		if (!group.length) return;
		const object = group[0];
		if (mod && !event.altKey && !event.shiftKey && lower === 'c') { event.preventDefault(); copyObjects(group); return; }
		if (!editable) return;
		if (mod && !event.altKey && !event.shiftKey) {
			if (lower === 'x') { event.preventDefault(); copyObjects(group); removeAll(group); return; }
			if (lower === 'd') { event.preventDefault(); pasteItems(group.map(strip)); return; }
		}
		// Enter or F2 on a text object edits its words on the slide, as in PowerPoint; Esc comes back to the object.
		if (group.length === 1 && object.kind === 'text' && (event.key === 'Enter' || event.key === 'F2') && !mod) { event.preventDefault(); void startTextEdit(object); return; }
		if (event.key === 'Delete' || event.key === 'Backspace') {
			event.preventDefault();
			removeAll(group);
			return;
		}
		if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
		event.preventDefault();
		const step = mod ? 0.002 : event.shiftKey ? 0.05 : 0.01;
		const dx = event.key === 'ArrowRight' ? step : event.key === 'ArrowLeft' ? -step : 0;
		const dy = event.key === 'ArrowDown' ? step : event.key === 'ArrowUp' ? -step : 0;
		if (event.altKey) {
			run(() => patchSceneObjects(session, slide.id, group.map((o) => ({ id: o.id, patch: { w: Math.max(0.02, Math.min(1 - o.x, o.w + dx)), h: Math.max(0.02, Math.min(1 - o.y, o.h + dy)) } }))));
			return;
		}
		const shift = clampShift(groupBounds!, dx, dy);
		run(() => patchSceneObjects(session, slide.id, group.map((o) => ({ id: o.id, patch: { x: Math.max(0, Math.min(1 - o.w, o.x + shift.dx)), y: Math.max(0, Math.min(1 - o.h, o.y + shift.dy)) } }))));
	}

	function copyObjects(list: SceneObject[]) {
		const items = list.map(strip);
		objectClipboard.object = items[0] ?? null;
		objectClipboard.group = items.length > 1 ? items : [];
	}
	/** One transaction for the whole group; focus returns to the slide so the keys keep working. */
	function removeAll(list: SceneObject[]) {
		run(() => removeSceneObjects(session, slide.id, list.map((o) => o.id)));
		void settle().then(() => stage?.focus());
	}
	/** A pasted or duplicated object lands a little down and right of where it came from, on top, and is selected. */
	function pasteObject(source: Omit<SceneObject, 'id' | 'z'> | SceneObject | null) {
		if (!source) return;
		const { id: _id, z: _z, ...rest } = source as SceneObject;
		pasteItems([rest]);
	}
	/** Pastes copies of a group together (same relative layout, one transaction, one undo) and selects them. */
	function pasteItems(items: Omit<SceneObject, 'id' | 'z'>[]) {
		const box = boundsOf(items);
		if (!box) return;
		run(() => {
			const dx = Math.max(0, Math.min(0.02, 1 - box.x - box.w)), dy = Math.max(0, Math.min(0.02, 1 - box.y - box.h));
			setSelection(addSceneObjects(session, slide.id, items.map((item) => ({ ...item, x: item.x + dx, y: item.y + dy }))));
		}, $_('office.slides.paste_failed'));
	}
	async function startTextEdit(object: SceneObject) {
		if (!editable || object.kind !== 'text') return;
		choose(object.id);
		editingText = object.id;
		await settle();
		textEditor?.focus();
		textEditor?.setSelectionRange(textEditor.value.length, textEditor.value.length);
	}
	/** Leaving the text puts focus back on the object, so the arrow keys move it again. */
	function endTextEdit(refocus = false) {
		const id = editingText;
		editingText = null;
		if (refocus && id) void settle().then(() => stage?.querySelector<HTMLElement>('.object-handle.chosen')?.focus());
	}

	/** Snap guides while dragging: slide fractions of the lines the moving group sits on. */
	let guides = $state<{ x: number[]; y: number[] }>({ x: [], y: [] });
	let drag: { ids: string[]; slideId: string; starts: Map<string, { x: number; y: number }>; bounds: Box; others: Box[]; elements: HTMLElement[]; px: number; py: number; width: number; height: number; target: HTMLElement; pointer: number; moved: boolean } | null = null;
	const additive = (event: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }) => event.shiftKey || event.ctrlKey || event.metaKey;
	function startDrag(event: PointerEvent, object: SceneObject) {
		// Shift / Ctrl / Cmd + click toggles the object in the selection and never starts a drag.
		if (event.button === 0 && additive(event)) { toggle(object.id); return; }
		const inside = ids.includes(object.id);
		const members = inside ? chosenSet : [object];
		if (!inside) choose(object.id);
		if (!editable || event.button !== 0 || !stage) return;
		const rect = stage.getBoundingClientRect();
		const target = event.currentTarget as HTMLElement;
		target.setPointerCapture(event.pointerId);
		const memberIds = members.map((o) => o.id);
		drag = {
			ids: memberIds, slideId: slide.id, starts: new Map(members.map((o) => [o.id, { x: o.x, y: o.y }])),
			bounds: boundsOf(members)!, others: (design?.objects || []).filter((o) => !memberIds.includes(o.id)),
			elements: Array.from(stage.querySelectorAll<HTMLElement>('.object-handle')).filter((el) => memberIds.includes(el.dataset.id || '')),
			px: event.clientX, py: event.clientY, width: rect.width, height: rect.height, target, pointer: event.pointerId, moved: false
		};
	}
	/** The group's shift for this pointer position: clamped to the slide, snapped unless Alt is held. */
	function shiftFor(event: PointerEvent) {
		const d = drag!;
		if (Math.hypot(event.clientX - d.px, event.clientY - d.py) >= 3) d.moved = true;
		return dragShift(d.bounds, d.others, (event.clientX - d.px) / d.width, (event.clientY - d.py) / d.height, { snap: !event.altKey, moved: d.moved });
	}
	function dragMove(event: PointerEvent) {
		if (!drag || event.pointerId !== drag.pointer) return;
		const shift = shiftFor(event);
		for (const element of drag.elements) element.style.transform = `translate(${shift.dx * drag.width}px,${shift.dy * drag.height}px)`;
		guides = shift.guides;
	}
	function finishDrag(event: PointerEvent, cancel = false) {
		const previous = drag;
		if (!previous) return;
		const shift = cancel ? { dx: 0, dy: 0 } : shiftFor(event);
		drag = null;
		guides = { x: [], y: [] };
		for (const element of previous.elements) element.style.transform = '';
		if (previous.target.hasPointerCapture(previous.pointer)) previous.target.releasePointerCapture(previous.pointer);
		if (cancel || previous.slideId !== slide.id || !session.scope.isCurrent()) return;
		const moving = previous.ids.map((id) => design?.objects.find((o) => o.id === id));
		if (moving.some((o) => !o)) return;
		for (const o of moving as SceneObject[]) {
			const start = previous.starts.get(o.id)!;
			if (o.x !== start.x || o.y !== start.y) {
				onerror(new Said($_('office.slides.moved_by_other')), '');
				return;
			}
		}
		if (!shift.dx && !shift.dy) return;
		run(() => patchSceneObjects(session, slide.id, (moving as SceneObject[]).map((o) => ({
			id: o.id,
			patch: { x: Math.max(0, Math.min(1 - o.w, o.x + shift.dx)), y: Math.max(0, Math.min(1 - o.h, o.y + shift.dy)) }
		}))));
	}

	/** A rubber band on empty slide area selects the objects it fully encloses (Shift / Ctrl / Cmd adds to the selection). */
	let band = $state<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
	let sweep: { pointer: number; rect: DOMRect; px: number; py: number; base: string[]; add: boolean; moved: boolean } | null = null;
	function startBand(event: PointerEvent) {
		const target = event.target as HTMLElement;
		if (event.button !== 0 || !stage || !design || target.closest('.object-handle, .object-grip, .object-editor')) return;
		event.preventDefault();
		stage.focus();
		stage.setPointerCapture(event.pointerId);
		const add = additive(event);
		sweep = { pointer: event.pointerId, rect: stage.getBoundingClientRect(), px: event.clientX, py: event.clientY, base: add ? ids : [], add, moved: false };
	}
	function bandMove(event: PointerEvent) {
		if (!sweep || event.pointerId !== sweep.pointer || !design) return;
		if (!sweep.moved && Math.hypot(event.clientX - sweep.px, event.clientY - sweep.py) < 3) return;
		sweep.moved = true;
		const at = (x: number, y: number) => ({ x: Math.max(0, Math.min(1, (x - sweep!.rect.left) / sweep!.rect.width)), y: Math.max(0, Math.min(1, (y - sweep!.rect.top) / sweep!.rect.height)) });
		const a = at(sweep.px, sweep.py), b = at(event.clientX, event.clientY);
		band = { x0: Math.min(a.x, b.x), y0: Math.min(a.y, b.y), x1: Math.max(a.x, b.x), y1: Math.max(a.y, b.y) };
		const box = band;
		const inside = design.objects.filter((o) => o.x >= box.x0 && o.y >= box.y0 && o.x + o.w <= box.x1 && o.y + o.h <= box.y1).map((o) => o.id);
		const next = design.objects.map((o) => o.id).filter((id) => inside.includes(id) || sweep!.base.includes(id));
		if (next.length !== ids.length || next.some((id, i) => id !== ids[i])) setSelection(next);
	}
	function bandEnd(event: PointerEvent) {
		const previous = sweep;
		if (!previous || event.pointerId !== previous.pointer) return;
		sweep = null;
		band = null;
		if (stage?.hasPointerCapture(previous.pointer)) stage.releasePointerCapture(previous.pointer);
		// A plain click on empty slide area deselects.
		if (!previous.moved && !previous.add && ids.length) setSelection([]);
	}
	/** Keyboard focus on an object selects it, so Tab and Shift + Tab walk the selection through the slide. */
	function focused(event: FocusEvent, object: SceneObject) {
		if (!(event.currentTarget as HTMLElement).matches(':focus-visible')) return;
		if (ids.includes(object.id) && (ids.length === 1 || !event.relatedTarget)) return;
		choose(object.id);
	}

	/** The corner grip resizes from the bottom-right; the outline previews, the object follows on release. */
	let grip: { id: string; slideId: string; x: number; y: number; w: number; h: number; px: number; py: number; width: number; height: number; pointer: number; target: HTMLElement } | null = null;
	function startResize(event: PointerEvent, object: SceneObject) {
		if (!editable || event.button !== 0 || !stage) return;
		event.stopPropagation();
		const rect = stage.getBoundingClientRect();
		const target = event.currentTarget as HTMLElement;
		target.setPointerCapture(event.pointerId);
		grip = { id: object.id, slideId: slide.id, x: object.x, y: object.y, w: object.w, h: object.h, px: event.clientX, py: event.clientY, width: rect.width, height: rect.height, pointer: event.pointerId, target };
		resizing = { id: object.id, w: object.w, h: object.h };
	}
	type Grip = NonNullable<typeof grip>;
	function sizeFrom(from: Grip, event: PointerEvent, object: SceneObject) {
		return {
			w: Math.max(0.02, Math.min(1 - object.x, from.w + (event.clientX - from.px) / from.width)),
			h: Math.max(0.02, Math.min(1 - object.y, from.h + (event.clientY - from.py) / from.height))
		};
	}
	function resizeMove(event: PointerEvent, object: SceneObject) {
		if (grip && event.pointerId === grip.pointer) resizing = { id: object.id, ...sizeFrom(grip, event, object) };
	}
	function finishResize(event: PointerEvent, cancel = false) {
		const previous = grip;
		grip = null;
		resizing = null;
		if (!previous) return;
		if (previous.target.hasPointerCapture(previous.pointer)) previous.target.releasePointerCapture(previous.pointer);
		if (cancel || previous.slideId !== slide.id || !session.scope.isCurrent()) return;
		const current = design?.objects.find((o) => o.id === previous.id);
		if (!current) return;
		if (current.w !== previous.w || current.h !== previous.h || current.x !== previous.x || current.y !== previous.y) {
			onerror(new Said($_('office.slides.sized_by_other')), '');
			return;
		}
		run(() => patchSceneObject(session, slide.id, current.id, sizeFrom(previous, event, current)));
	}

	const arrangeItems = $derived.by((): MenuEntry[] => {
		const group = chosenSet, objects = design?.objects || [];
		if (!group.length) return [];
		// One object aligns to the slide; several align to each other's bounds (as PowerPoint does).
		const frame: Box = group.length > 1 ? groupBounds! : { x: 0, y: 0, w: 1, h: 1 };
		const place = (fn: (o: SceneObject) => Partial<SceneObject>) => run(() => patchSceneObjects(session, slide.id, group.map((o) => ({ id: o.id, patch: fn(o) }))));
		const top = Math.max(0, ...objects.map((o) => o.z)), bottom = Math.min(0, ...objects.map((o) => o.z));
		return [
			{ id: 'left', label: $_('office.slides.align_left'), icon: 'alignLeft', disabled: !editable, onSelect: () => place(() => ({ x: frame.x })) },
			{ id: 'center', label: $_('office.slides.center_across'), icon: 'alignCenter', disabled: !editable, onSelect: () => place((o) => ({ x: Math.max(0, frame.x + (frame.w - o.w) / 2) })) },
			{ id: 'right', label: $_('office.slides.align_right'), icon: 'alignRight', disabled: !editable, onSelect: () => place((o) => ({ x: Math.max(0, frame.x + frame.w - o.w) })) },
			{ id: 'top', label: $_('office.slides.align_top'), icon: 'alignLeft', disabled: !editable, onSelect: () => place(() => ({ y: frame.y })) },
			{ id: 'middle', label: $_('office.slides.center_down'), icon: 'columns', disabled: !editable, onSelect: () => place((o) => ({ y: Math.max(0, frame.y + (frame.h - o.h) / 2) })) },
			{ id: 'bottom', label: $_('office.slides.align_bottom'), icon: 'alignRight', disabled: !editable, onSelect: () => place((o) => ({ y: Math.max(0, frame.y + frame.h - o.h) })) },
			{ id: 'duplicate', label: $_('office.slides.copy_here'), icon: 'copy', shortcut: 'Ctrl D', disabled: !editable, onSelect: () => pasteItems(group.map(strip)) },
			{ id: 'sep', type: 'separator', label: '' },
			{ id: 'forward', label: $_('office.slides.forward'), icon: 'layers', disabled: !editable, onSelect: () => run(() => patchSceneObjects(session, slide.id, group.map((o, i) => ({ id: o.id, patch: { z: Math.min(999999, top + 1 + i) } })))) },
			{ id: 'back', label: $_('office.slides.back'), icon: 'layers', disabled: !editable, onSelect: () => run(() => patchSceneObjects(session, slide.id, group.map((o, i) => ({ id: o.id, patch: { z: Math.max(-999999, bottom - group.length + i) } })))) }
		];
	});

	/** One tab stop for the Add to slide row; arrows move between its keys. */
	function rove(event: KeyboardEvent) {
		const keys = Array.from((event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
		const index = keys.indexOf(document.activeElement as HTMLButtonElement);
		if (index < 0) return;
		let next = -1;
		if (event.key === 'ArrowRight') next = (index + 1) % keys.length;
		else if (event.key === 'ArrowLeft') next = (index - 1 + keys.length) % keys.length;
		else if (event.key === 'Home') next = 0;
		else if (event.key === 'End') next = keys.length - 1;
		if (next < 0) return;
		event.preventDefault();
		for (const key of keys) key.tabIndex = -1;
		keys[next].tabIndex = 0;
		keys[next].focus();
	}
</script>

<div class="present-board">
	{#if design && editable}
		<!-- svelte-ignore a11y_interactive_supports_focus -->
		<div class="w-tool present-insert" role="toolbar" aria-label={$_('office.slides.add_row')} tabindex="-1" onkeydown={rove}>
			{#each KINDS as item, index (item.kind)}
				<Tooltip text={item.label} placement="bottom">
					<button type="button" class="w-ibtn" aria-label={item.label} tabindex={index === 0 ? 0 : -1} onclick={() => add(item.kind)}><Icon name={item.icon} /></button>
				</Tooltip>
			{/each}
		</div>
	{/if}
	<div class="present-board__stage">
		<div class="present-board__frame" style:--present-ratio={ratio}>
			<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_static_element_interactions, a11y_no_noninteractive_element_interactions -->
			<div
				class="designer-stage"
				bind:this={stage}
				tabindex="-1"
				role="group"
				aria-label={$_('office.slides.objects')}
				onkeydown={keys}
				onpointerdown={startBand}
				onpointermove={bandMove}
				onpointerup={bandEnd}
				onpointercancel={bandEnd}
			>
				<AudienceSlideView {slide} {aspect} />
				{#if design}
					{#each design.objects as object, index (object.id)}
						{@const size = resizing?.id === object.id ? resizing : object}
						<button
							type="button"
							class="object-handle"
							class:chosen={ids.includes(object.id)}
							data-id={object.id}
							style:left={`${object.x * 100}%`}
							style:top={`${object.y * 100}%`}
							style:width={`${size.w * 100}%`}
							style:height={`${size.h * 100}%`}
							aria-label={`${KIND_NAME[object.kind]} ${index + 1}${object.text ? `: ${object.text.slice(0, 40)}` : ''}`}
							aria-pressed={ids.includes(object.id)}
							aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown Control+ArrowRight Alt+ArrowRight Alt+ArrowDown Delete Enter Control+A Control+C Control+X Control+V Control+D"
							onclick={(event) => { if (event.detail === 0) choose(object.id); }}
							ondblclick={() => void startTextEdit(object)}
							onfocus={(event) => focused(event, object)}
							onpointerdown={(event) => startDrag(event, object)}
							onpointermove={dragMove}
							onpointerup={(event) => finishDrag(event)}
							onpointercancel={(event) => finishDrag(event, true)}
						></button>
						{#if selected === object.id && editable}
							<span
								class="object-grip"
								aria-hidden="true"
								style:left={`${(object.x + size.w) * 100}%`}
								style:top={`${(object.y + size.h) * 100}%`}
								onpointerdown={(event) => startResize(event, object)}
								onpointermove={(event) => resizeMove(event, object)}
								onpointerup={(event) => finishResize(event)}
								onpointercancel={(event) => finishResize(event, true)}
							></span>
						{/if}
					{/each}
					{#each guides.x as at (at)}<span class="snap-guide snap-guide--v" aria-hidden="true" style:left={`${at * 100}%`}></span>{/each}
					{#each guides.y as at (at)}<span class="snap-guide snap-guide--h" aria-hidden="true" style:top={`${at * 100}%`}></span>{/each}
					{#if band}<span class="rubber-band" aria-hidden="true" style:left={`${band.x0 * 100}%`} style:top={`${band.y0 * 100}%`} style:width={`${(band.x1 - band.x0) * 100}%`} style:height={`${(band.y1 - band.y0) * 100}%`}></span>{/if}
					{#if editingText && chosen && chosen.id === editingText && chosen.kind === 'text' && editable}
						<!-- Opaque, so the slide's own copy of the words does not show through behind the caret. -->
						<textarea
							class="object-editor"
							bind:this={textEditor}
							aria-label={$_('office.slides.slide_text')}
							maxlength="6000"
							value={chosen.text}
							style:left={`${chosen.x * 100}%`}
							style:top={`${chosen.y * 100}%`}
							style:width={`${chosen.w * 100}%`}
							style:height={`${chosen.h * 100}%`}
							style:font-size={`${chosen.fontSize / 10}cqw`}
							style:color={chosen.color}
							style:background={chosen.fill && chosen.fill !== 'transparent' ? chosen.fill : scenePalette[design?.theme ?? 'paper'].background}
							style:text-align={chosen.align}
							oninput={(event) => patch({ text: event.currentTarget.value })}
							onkeydown={(event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); endTextEdit(true); } }}
							onblur={() => endTextEdit()}
						></textarea>
					{/if}
				{/if}
			</div>
		</div>
	</div>
	{@render below?.()}
</div>

<aside class="present-inspector" aria-label={$_('office.slides.inspector')}>
	<div class="present-inspector__head">
		<Segmented
			label={$_('office.slides.inspector')}
			class="present-inspector__seg"
			value={tab}
			options={[
				{ value: 'slide', label: $_('office.slides.slide') },
				{ value: 'object', label: $_('office.slides.object'), disabled: !design, title: design ? undefined : $_('office.slides.object_off') }
			]}
			onchange={(value) => (tab = value as 'slide' | 'object')}
		/>
	</div>
	<div class="present-inspector__body">
		{#if tab === 'slide'}
			{@render slideFields()}
			{#if design}
				<label class="present-field">
					<span class="w-label">{$_('office.slides.theme')}</span>
					<span class="w-field"><select aria-label={$_('office.slides.theme')} value={design.theme} disabled={!editable} onchange={(event) => run(() => setSceneTheme(session, slide.id, event.currentTarget.value as SceneTheme))}><option value="paper">{$_('office.slides.paper')}</option><option value="night">{$_('office.slides.night')}</option><option value="ocean">{$_('office.slides.ocean')}</option></select></span>
				</label>
			{/if}
			<section class="present-inspector__group" aria-labelledby="present-canvas-kicker">
				<h3 class="w-kicker present-inspector__kicker" id="present-canvas-kicker">{design ? $_('office.slides.arrange_again') : $_('office.slides.arrange_free')}</h3>
				<span class="w-field"><select aria-label={$_('office.slides.preset')} bind:value={preset} disabled={!editable}>{#each PRESETS as item (item.value)}<option value={item.value}>{item.label}</option>{/each}</select></span>
				<button type="button" class="w-btn w-btn--sm present-inspector__wide" disabled={!editable} onclick={apply}>{$_('office.slides.preset_use')}</button>
				<p class="present-hint">{$_(design ? 'office.slides.preset_replaces' : 'office.slides.preset_turns')}{#if preset === 'chart'}{' '}{$_('office.slides.preset_chart')}{/if}</p>
			</section>
			{@render slideFooter()}
		{:else if chosen}
			<label class="present-field">
				<span class="w-label">{$_('office.slides.object')}</span>
				<span class="w-field"><select aria-label={$_('office.slides.pick')} value={chosen.id} onchange={(event) => choose(event.currentTarget.value)}>{#each design?.objects || [] as object, index (object.id)}<option value={object.id}>{KIND_NAME[object.kind]} {index + 1}{object.text ? ` · ${object.text.slice(0, 24)}` : ''}</option>{/each}</select></span>
			</label>
			<section class="present-inspector__group" aria-labelledby="present-box-kicker">
				<h3 class="w-kicker present-inspector__kicker" id="present-box-kicker">{$_('office.slides.box')}</h3>
				<div class="present-grid4">
					{#each (['x', 'y', 'w', 'h'] as const) as field (field)}
						<label class="present-num">
							<span class="present-num__name" aria-hidden="true">{field.toUpperCase()}</span>
							<input class="w-field" type="number" aria-label={$_(`office.slides.box_${field}`)} title={$_('office.slides.box_of', { values: { name: $_(`office.slides.box_${field}`) } })} min="0" max="100" step="1" value={percent(chosen[field as 'x' | 'y' | 'w' | 'h'])} disabled={!editable} onchange={(event) => number(field as 'x' | 'y' | 'w' | 'h', Number(event.currentTarget.value) / 100)} />
							<span class="present-num__unit" aria-hidden="true">%</span>
						</label>
					{/each}
				</div>
				<button type="button" class="w-btn w-btn--sm present-inspector__wide" aria-haspopup="menu" aria-expanded={arrangeOpen} disabled={!editable} onclick={(event) => { arrangeAnchor = event.currentTarget; arrangeOpen = !arrangeOpen; }}>
					<Icon name="layers" size={16} />{$_('office.slides.arrange')}<Icon name="chevDown" size={14} />
				</button>
			</section>
			{#if chosen.kind !== 'image'}
				<section class="present-inspector__group" aria-labelledby="present-look-kicker">
					<h3 class="w-kicker present-inspector__kicker" id="present-look-kicker">{$_('office.slides.look')}</h3>
					<div class="present-row">
						{#if chosen.kind !== 'rect' && chosen.kind !== 'ellipse' && chosen.kind !== 'line'}
							<label class="present-num present-num--wide">
								<span class="present-num__name">{$_('office.slides.size')}</span>
								<input class="w-field" type="number" aria-label={$_('office.slides.font_size')} min="12" max="72" value={chosen.fontSize} disabled={!editable} onchange={(event) => number('fontSize', Number(event.currentTarget.value))} />
							</label>
						{/if}
						<label class="present-swatch" title={chosen.kind === 'line' ? $_('office.slides.line_color') : $_('office.slides.text_color')}>
							<input type="color" aria-label={$_('office.slides.text_color')} value={chosen.color} disabled={!editable} onchange={(event) => patch({ color: event.currentTarget.value })} />
							<span>{chosen.kind === 'line' || chosen.kind === 'ellipse' ? $_('office.slides.line') : $_('office.slides.text')}</span>
						</label>
						{#if chosen.kind !== 'line'}
							<label class="present-swatch" class:present-swatch--none={chosen.fill === 'transparent'} title={$_('office.slides.fill_color')}>
								<input type="color" aria-label={$_('office.slides.fill_color')} value={chosen.fill === 'transparent' ? '#FFFFFF' : chosen.fill} disabled={!editable} onchange={(event) => patch({ fill: event.currentTarget.value })} />
								<span>{$_('office.slides.fill')}</span>
							</label>
							<button type="button" class="w-btn w-btn--quiet w-btn--sm" aria-pressed={chosen.fill === 'transparent'} disabled={!editable} onclick={() => patch({ fill: 'transparent' })}>{$_('office.slides.no_fill')}</button>
						{/if}
					</div>
					{#if chosen.kind === 'text' || chosen.kind === 'table' || chosen.kind === 'chart'}
						<Segmented
							label={$_('office.slides.text_align')}
							value={chosen.align}
							disabled={!editable}
							options={[
								{ value: 'left', label: $_('office.slides.left'), icon: 'alignLeft', iconOnly: true },
								{ value: 'center', label: $_('office.slides.center'), icon: 'alignCenter', iconOnly: true },
								{ value: 'right', label: $_('office.slides.right'), icon: 'alignRight', iconOnly: true }
							]}
							onchange={(value) => patch({ align: value as SceneObject['align'] })}
						/>
					{/if}
				</section>
			{/if}
			{#if CONTENT[chosen.kind]}
				{@const content = CONTENT[chosen.kind]!}
				<label class="present-field">
					<span class="w-label">{content.label}</span>
					<textarea class="w-field present-area" aria-label={$_('office.slides.content')} value={chosen.text} maxlength="6000" disabled={!editable} oninput={(event) => patch({ text: event.currentTarget.value })}></textarea>
					{#if content.hint}<span class="present-hint">{content.hint}</span>{/if}
				</label>
			{/if}
			{#if chosen.kind === 'image'}
				<section class="present-inspector__group" aria-labelledby="present-image-kicker">
					<h3 class="w-kicker present-inspector__kicker" id="present-image-kicker">{$_('office.slides.image')}</h3>
					<button type="button" class="w-btn w-btn--sm present-inspector__wide" disabled={!editable || busy} onclick={() => imageInput?.click()}><Icon name="image" size={16} />{chosen.image ? $_('office.slides.image_replace') : $_('office.slides.image_pick')}</button>
					<Segmented
						label={$_('office.slides.fit_or_cut')}
						value={chosen.fit}
						disabled={!editable}
						options={[{ value: 'contain', label: $_('office.slides.fit') }, { value: 'cover', label: $_('office.slides.cut') }]}
						onchange={(value) => patch({ fit: value as SceneObject['fit'] })}
					/>
					{#if chosen.fit === 'cover'}
						<label class="present-field present-field--range"><span class="present-num__name">{$_('office.slides.cut_across')}</span><input class="w-range" type="range" aria-label={$_('office.slides.cut_across')} min="0" max="1" step="0.01" value={chosen.cropX} style:--w-range-fill={`${chosen.cropX * 100}%`} disabled={!editable} oninput={(event) => number('cropX', Number(event.currentTarget.value))} /></label>
						<label class="present-field present-field--range"><span class="present-num__name">{$_('office.slides.cut_down')}</span><input class="w-range" type="range" aria-label={$_('office.slides.cut_down')} min="0" max="1" step="0.01" value={chosen.cropY} style:--w-range-fill={`${chosen.cropY * 100}%`} disabled={!editable} oninput={(event) => number('cropY', Number(event.currentTarget.value))} /></label>
						{#if chosen.image}
							<button type="button" class="w-btn w-btn--sm present-inspector__wide" disabled={!editable || busy} onclick={() => void finishCrop()}>{$_('office.slides.cut_done')}</button>
							<p class="present-hint">{$_('office.slides.cut_hint')}</p>
						{/if}
					{/if}
					{#if busy}<p class="present-hint" role="status">{$_('office.slides.image_busy')}</p>{/if}
				</section>
			{/if}
			<button type="button" class="w-btn w-btn--quiet w-btn--sm present-inspector__remove" disabled={!editable} onclick={() => { const object = chosen; if (object) run(() => removeSceneObject(session, slide.id, object.id)); }}><Icon name="trash" size={16} />{$_('office.slides.object_remove')}</button>
		{:else if multi}
			<section class="present-inspector__group" aria-labelledby="present-multi-kicker">
				<h3 class="w-kicker present-inspector__kicker" id="present-multi-kicker">{$_('office.slides.many_count', { values: { count: chosenSet.length } })}</h3>
				<p class="present-hint" role="status">{$_('office.slides.many')} {groupBounds ? $_('office.slides.many_size', { values: { width: percent(groupBounds.w), height: percent(groupBounds.h) } }) : ''}</p>
				<button type="button" class="w-btn w-btn--sm present-inspector__wide" aria-haspopup="menu" aria-expanded={arrangeOpen} disabled={!editable} onclick={(event) => { arrangeAnchor = event.currentTarget; arrangeOpen = !arrangeOpen; }}>
					<Icon name="layers" size={16} />{$_('office.slides.align_and')}<Icon name="chevDown" size={14} />
				</button>
			</section>
			<button type="button" class="w-btn w-btn--quiet w-btn--sm present-inspector__remove" disabled={!editable} onclick={() => removeAll(chosenSet)}><Icon name="trash" size={16} />{$_('office.slides.many_remove', { values: { count: chosenSet.length } })}</button>
		{:else}
			<div class="present-inspector__empty">
				<p class="present-inspector__empty-title">{$_('office.slides.none')}</p>
				<p class="present-hint">{$_('office.slides.none_hint')}</p>
			</div>
		{/if}
	</div>
</aside>
<Menu label={$_('office.slides.arrange')} anchor={arrangeAnchor} bind:open={arrangeOpen} items={arrangeItems} heading={chosen ? KIND_NAME[chosen.kind] : multi ? $_('office.slides.many_count', { values: { count: chosenSet.length } }) : null} />
<input class="workspace-file-input" bind:this={imageInput} type="file" accept="image/png,image/jpeg,image/webp" onchange={(event) => { const file = event.currentTarget.files?.[0]; event.currentTarget.value = ''; if (file) void image(file); }} />
