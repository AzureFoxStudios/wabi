<!--
	The street map. It opens where this person left it, finds what is on it, says what was tapped, and passes
	a spot on: into a chat, to their own pins and lists, or to another map. Where they are, where home is and
	what they look for stays on this device.
-->
<script lang="ts">
	import { onMount, tick, untrack } from 'svelte';
	import { get } from 'svelte/store';
	import { locale } from 'svelte-i18n';
	import type { GeoJSONSource, Map as VectorMap, Marker as MapMarker, VectorTileSource } from 'maplibre-gl';
	import 'maplibre-gl/dist/maplibre-gl.css';
	import { _ } from '$lib/i18n';
	import { accessibilityReducedMotion } from '$lib/accessibility';
	import { askText } from '$lib/ask';
	import { hasMessageBox } from '$lib/channelGlyph';
	import { openChannel } from '$lib/channelNavigation';
	import { currentChannel } from '$lib/channelStore';
	import { composerHandoff, dismissComposerHandoff, MAX_HANDOFF, stageComposerHandoff } from '$lib/composerHandoff';
	import ChannelPickerDialog from '$lib/components/ChannelPickerDialog.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import LoadLine from '$lib/components/ui/LoadLine.svelte';
	import Menu from '$lib/components/ui/Menu.svelte';
	import Select from '$lib/components/ui/Select.svelte';
	import { isFailedModuleLoad } from '$lib/failedScreenLoad';
	import { copyWords, thingWorld } from '$lib/context-menu/thingActs';
	import { showThingMenu } from '$lib/context-menu/openThing';
	import { thing, type Thing } from '$lib/context-menu/thing';
	import type { ThingActions } from '$lib/context-menu/thingItems';
	import ThingDots from '$lib/context-menu/ThingDots.svelte';
	import { isDetachedWindow } from '$lib/detachedSession';
	import { currentServer } from '$lib/fileLinks/uploadLinkStore';
	import { askedSpot, spotLink, spotMessage, spotName, type MapSpot } from '$lib/mapSpot';
	import { currentUser } from '$lib/presenceIdentity';
	import { getDMOtherUser, userLookup } from '$lib/userLookupStore';
	import type { Channel } from '$lib/socket-types';
	import { isTauriRuntime } from '$lib/tauri-platform';
	import { toast } from '$lib/toast';
	import { elsewhere, searchElsewhere } from './elsewhere';
	import MapSearch from './MapSearch.svelte';
	import { MAX_PINS, waypointVolumes, type MapWaypoint } from './mapWaypoints';
	import SavedSpots from './SavedSpots.svelte';
	import { asLine, farWords, lengthOf, MAX_LISTS, metresBetween, moved, spotsOf, withSpot, type On, type SpotList } from './spotLists';
	import StreetCard from './StreetCard.svelte';
	import { LOOKS, paintLook } from './streetLook';
	import { changed, home, keepHome, keepLists, keepPins, keepView, lastView, lists as keptLists, pins as keptPins, world, watchOtherWindows, type MapView } from './streetMemory';
	import { ALSO, listsNamed, namesHere, pinsNamed, plain, type Hit, type Named, type Section } from './streetSearch';
	import { lighter } from './streetStyle';
	import { thingAt, type At, type StreetThing } from './streetThings';
	import { whereAmI } from './whereAmI';

	/** `latitude` and `longitude`: a saved place of this server, which the map shows instead of the last view. */
	/** `glance`: only a look at it. It asks nothing, keeps nothing and leaves a spot from a link to the real map. */
	let { latitude, longitude, glance = false }: { latitude?: number; longitude?: number; glance?: boolean } = $props();

	const STYLE = import.meta.env.VITE_WABI_MAP_STYLE_URL || 'https://tiles.openfreemap.org/styles/liberty';
	/** From here on a tap means a neighbourhood and not half a country. */
	const HOME_ZOOM = 11;
	const CLOSE_ZOOM = 16;
	/** How much of the map a place fills that is more than a door. */
	const AREA_ZOOM: Record<string, number> = { continent: 3, country: 5, region: 7, city: 11, island: 12, town: 13, village: 14, district: 14, area: 13 };

	let host: HTMLDivElement;
	let ownControls: HTMLDivElement;
	let marks: Record<'spot' | 'home' | 'me', HTMLElement | undefined> = $state({ spot: undefined, home: undefined, me: undefined });
	let map: VectorMap | undefined;
	/** Where the map opens, as long as it is not there yet. */
	let start = world();
	let Marker: typeof MapMarker | undefined;
	const placed = new Map<string, MapMarker>();
	let ready = $state(false);
	let busy = $state(true);
	let error = $state('');
	let holes = $state(false);
	let palette = $state('atlas');
	let tilted = $state(false);
	let buildingOpacity = $state(0.65);
	let pins = $state<MapWaypoint[]>([]);
	let lists = $state<SpotList[]>([]);
	let homeView = $state<MapView | null>(null);
	let me = $state<{ latitude: number; longitude: number; accuracy: number } | null>(null);
	const styles = $derived(['atlas', 'parchment', 'moonlight', 'sakura'].map((value) => ({ value, label: $_(`map_stage.style_${value}`) })));

	// ---- what is on the card ----
	/** One card at a time. A question goes first, then measuring, then a spot, then the list that is open behind it. */
	type Card = StreetThing & { of: 'spot' | 'home' | 'me' | 'pin'; pin?: string; /** Came with a link: the sender's name for it stays. */ sent?: boolean; /** What the map calls it, where somebody gave it a name of their own. */ sign?: string };
	let card = $state<Card | null>(null);
	/** The map waits for a tap: on home, or on where this person is. */
	let asking = $state<'home' | 'me' | null>(null);
	let found = $state<MapView | null>(null);
	let closer = $state(false);
	let why = $state('');
	/** On its way into a chat: what it is called, and what the message says. */
	let sending = $state<{ what: string; text: string } | null>(null);
	/** The spots tapped one after another, while somebody measures. */
	let measuring = $state<On[] | null>(null);
	let openedList = $state('');
	const list = $derived(lists.find(({ id }) => id === openedList) ?? null);
	const speech = $derived(($locale ?? 'en').split('-')[0]);
	const wayOf = (spots: On[]): string => (spots.length > 1 ? $_('street_map.straight', { values: { distance: farWords(lengthOf(spots), speech) } }) : '');
	const listSpots = $derived(list ? spotsOf(list, pins) : []);
	const listLines = $derived([[$_('street_map.spots', { values: { count: listSpots.length } }), wayOf(listSpots)].filter(Boolean).join(' · '), listSpots.length < 2 ? $_('street_map.fill_list') : '']);
	let panel = $state<'saved' | 'look' | null>(null);
	let cardHeight = $state(0);
	let stageWidth = $state(0);
	let stageHeight = $state(0);

	const pinAt = (from: Card): MapWaypoint | undefined => pins.find(({ id }) => id === from.pin) ?? pins.find((pin) => Math.abs(pin.latitude - from.latitude) < 2e-5 && Math.abs(pin.longitude - from.longitude) < 2e-5);
	const pinOfCard = $derived(card && pinAt(card));
	const inLists = $derived(pinOfCard ? lists.filter((one) => one.pins.includes(pinOfCard.id)) : []);
	const word = $derived(card?.kind ? $_(`street_map.kinds.${card.kind}`) : '');
	const title = $derived(!card ? '' : card.name || $_(`street_map.is_${card.of}`));
	const near = $derived(card?.near ? $_('street_map.near', { values: { street: card.near } }) : '');
	const lines = $derived(!card ? [] : [
		[word, card.local].filter(Boolean).join(' · '),
		near,
		card.of === 'me' && me && me.accuracy > 30 ? $_('street_map.give_or_take', { values: { distance: farWords(me.accuracy, speech) } }) : '',
		inLists.length ? $_('street_map.in_lists', { values: { names: inLists.map(({ name }) => name).join(', ') } }) : '',
		card.of === 'home' || card.of === 'pin' ? $_('street_map.only_here') : ''
	]);
	const questionLines = $derived([why, found ? $_('street_map.home_found') : closer ? $_('street_map.tap_closer') : asking === 'home' ? $_('street_map.tap_home') : why ? '' : $_('street_map.tap_me'), asking === 'home' ? $_('street_map.only_here') : '']);
	const cardOpen = $derived(Boolean(card || asking || measuring || list));
	const measureTitle = $derived(!measuring?.length ? $_('street_map.measure_first') : measuring.length === 1 ? $_('street_map.measure_next') : farWords(lengthOf(measuring), speech));
	const measureLines = $derived(measuring && measuring.length > 1 ? [$_('street_map.measured')] : []);
	const calm = (): boolean => window.matchMedia('(prefers-reduced-motion: reduce)').matches || get(accessibilityReducedMotion);

	function mark(what: 'spot' | 'home' | 'me', at: { latitude: number; longitude: number } | null): void {
		const element = marks[what];
		if (!map || !Marker || !element) return;
		if (!at) { placed.get(what)?.remove(); placed.delete(what); return; }
		let marker = placed.get(what);
		if (!marker) placed.set(what, marker = new Marker({ element, anchor: what === 'spot' ? 'bottom' : 'center' }));
		marker.setLngLat([at.longitude, at.latitude]).addTo(map);
	}

	/** The button that was pressed goes with its card: the keyboard goes on from the map. */
	function keepFocus(): void {
		if (document.activeElement?.closest('.street-card, .map-bar') && host?.parentElement?.contains(document.activeElement)) host.focus({ preventScroll: true });
	}
	function closePanel(): void { if (panel) keepFocus(); panel = null; }
	function show(next: Card | null): void {
		if (!next || !card) keepFocus();
		if (next) measuring = null;
		card = next;
		mark('spot', next && (next.of === 'spot' || next.of === 'pin') ? next : null);
	}

	/** Near by it glides there; far away it is there at once, and nothing on the way is fetched. */
	function go({ latitude, longitude, zoom }: MapView): void {
		if (!map) { start = { latitude, longitude, zoom }; return; }
		const to = map.project([longitude, latitude]), { clientWidth, clientHeight } = host;
		const close = Math.abs(to.x - clientWidth / 2) < clientWidth * 2 && Math.abs(to.y - clientHeight / 2) < clientHeight * 2;
		const view = { center: [longitude, latitude] as [number, number], zoom };
		if (close && !calm()) map.easeTo({ ...view, duration: 500 });
		else map.jumpTo(view);
	}

	const language = (): string => (get(locale) ?? 'en').split('-')[0];
	const reachOf = (event: unknown): number => ((event as PointerEvent | undefined)?.pointerType === 'mouse' ? 6 : 14);

	function tap(at: At, reach: number): void {
		if (!map) return;
		panel = null;
		if (asking) return answer(at);
		if (measuring) { const { lng, lat } = map.unproject([at.x, at.y]).wrap(); measuring = [...measuring, { latitude: lat, longitude: lng }]; return; }
		const pin = ready ? map.queryRenderedFeatures([[at.x - reach, at.y - reach], [at.x + reach, at.y + reach]], { layers: ['wabi-waypoint-flat', 'wabi-waypoint-3d'] })[0]?.properties.id : undefined;
		const kept = pins.find(({ id }) => id === pin);
		if (kept) return showPin(kept);
		show({ ...thingAt(map, at, reach, language()), of: 'spot' });
	}

	const cardOf = (pin: MapWaypoint): Card => ({ latitude: pin.latitude, longitude: pin.longitude, name: pin.name, local: '', kind: '', near: '', of: 'pin', pin: pin.id });
	const showPin = (pin: MapWaypoint): void => show(cardOf(pin));
	function openPin(pin: MapWaypoint): void {
		endQuestion(); closePanel();
		go({ ...pin, zoom: Math.max(CLOSE_ZOOM, map?.getZoom() ?? 0) });
		showPin(pin);
	}

	/** No sign at a door: a name that reaches over many spots. */
	const STRETCHES = new Set(['street', 'highway', 'path', 'railway', 'water', ...Object.keys(AREA_ZOOM)]);
	/** What the map learned since the card came: the street beside it, and what it is that a link names. */
	function learn(): void {
		if (!map || !ready || !card || (!card.sent && (card.near || card.kind))) return;
		const seen = thingAt(map, map.project([card.longitude, card.latitude]), 14, language());
		// Home and "You are here" have no name of the map's, and get none.
		const same = Boolean(card.name) && Boolean(seen.name) && [seen.name, seen.local].includes(card.name);
		if (same) card = { ...card, name: seen.name, local: seen.local, kind: seen.kind, near: seen.near, sign: seen.name, sent: false };
		// Kept from the shop itself, it lies where the shop's sign does; beside it, it is something else.
		else if (card.of === 'pin' && seen.name && !STRETCHES.has(seen.kind) && metresBetween(seen, card) < 3) card = { ...card, kind: seen.kind, near: seen.near, local: seen.name, sign: seen.name };
		else if (!card.near) {
			const near = seen.near || (seen.kind === 'street' && map.getZoom() >= 14 ? seen.name : '');
			if (near) card = { ...card, near };
		}
	}

	// ---- home, and where this person is ----
	let question = 0;
	/** Whatever was asked or looked for is over, and no late answer counts any more. */
	function endQuestion(): void {
		question += 1;
		if (asking) keepFocus();
		asking = null; found = null; why = '';
		mark('home', homeView);
	}
	function ask(what: 'home' | 'me'): void {
		endQuestion();
		show(null);
		closePanel(); measuring = null;
		asking = what;
		closer = (map?.getZoom() ?? 0) < HOME_ZOOM;
	}
	function stopAsking(): void {
		if (asking === 'home' && !lastView()) remember();
		endQuestion();
	}
	function answer(at: At): void {
		if (!map) return;
		// A finger on the map knows better than what the device may still find.
		question += 1; why = '';
		const { lng, lat } = map.unproject([at.x, at.y]).wrap(), zoom = map.getZoom();
		if (zoom < HOME_ZOOM) { go({ latitude: lat, longitude: lng, zoom: Math.min(HOME_ZOOM + 2, zoom + 4) }); return; }
		if (asking === 'me') { endQuestion(); arrived({ latitude: lat, longitude: lng, accuracy: 0 }, zoom); return; }
		found = { latitude: lat, longitude: lng, zoom };
		mark('home', found);
	}
	function setHome(view: MapView): void {
		homeView = { ...view, zoom: Math.max(HOME_ZOOM, view.zoom) };
		const kept = keepHome(homeView);
		toast($_(kept ? 'street_map.home_kept' : 'street_map.not_kept'), kept ? {} : { tone: 'error' });
		endQuestion();
	}
	function goHome(): void {
		if (!homeView) return ask('home');
		endQuestion();
		go(homeView);
		show({ ...homeView, name: '', local: '', kind: '', near: '', of: 'home' });
	}
	function forgetHome(): void {
		const before = homeView;
		homeView = null; keepHome(null); mark('home', null); show(null);
		toast($_('street_map.home_gone'), { action: $_('settings_cmd.undo'), onAction: () => { if (before) { homeView = before; keepHome(before); mark('home', before); } } });
	}
	function arrived(here: NonNullable<typeof me>, zoom: number): void {
		me = here;
		mark('me', here);
		drawReach();
		go({ ...here, zoom });
		show({ latitude: here.latitude, longitude: here.longitude, name: '', local: '', kind: '', near: '', of: 'me' });
	}
	async function findMe(): Promise<void> {
		const forHome = asking === 'home';
		if (!forHome) ask('me');
		const mine = ++question;
		why = $_('street_map.looking');
		const here = await whereAmI();
		// The answer may be there before the map is.
		if (mine !== question || gone) return;
		// Our own apps have no such setting to allow it in.
		if (typeof here === 'string') { why = $_(`street_map.nowhere_${here === 'refused' && isTauriRuntime() ? 'unknown' : here}`); return; }
		why = '';
		const zoom = Math.max(HOME_ZOOM, Math.min(CLOSE_ZOOM, Math.round(24 - Math.log2(Math.max(here.accuracy, 50)))));
		if (!forHome) { endQuestion(); arrived(here, zoom); return; }
		found = { ...here, zoom: Math.min(zoom, 15) };
		go(found);
		mark('home', found);
	}

	// ---- passing a spot on ----
	/** Close enough that whoever opens it sees the same shop. */
	const spotOf = (from: Card): MapSpot => ({ latitude: from.latitude, longitude: from.longitude, zoom: Math.max(from.of === 'pin' || (from.kind && from.near) ? CLOSE_ZOOM : 1, map?.getZoom() ?? CLOSE_ZOOM), name: from.name });
	/** Somebody's home and where they stand keep those words for themselves: others read which street it is at. */
	const wordsFor = (from: Card): string => from.name || (from.near ? $_('street_map.near', { values: { street: from.near } }) : $_('street_map.a_spot'));

	/** As others can use it. Where the private tunnel lets nobody in, Wabi still reads the spot from it. */
	function messageFor(from: Card): string {
		const link = spotLink(spotOf(from), currentServer());
		return spotMessage(wordsFor(from), thingWorld().outside(link) ?? link, $_('street_map.a_spot'));
	}
	function send(what: string, text: string): void {
		// A window of its own has no chat beside it.
		if (isDetachedWindow()) void copyWords(text, $_('street_map.copied_for_chat'));
		else sending = { what, text };
	}
	const putInChat = (from: Card): void => send(wordsFor(from), messageFor(from));
	/** The name, and under it each spot with a link of its own. */
	function listInChat(one: SpotList): void {
		const text = [spotName(one.name), ...spotsOf(one, pins).map((pin, at) => `${at + 1}. ${messageFor(cardOf(pin))}`)].join('\n');
		if (text.length > MAX_HANDOFF) toast($_('street_map.list_too_long'), { tone: 'error' });
		else send(one.name, text);
	}
	const nameOf = (channel: Channel): string => (channel.type === 'dm' && getDMOtherUser(channel, $currentUser, $userLookup)?.username) || channel.name;
	async function putInto(channelId: string): Promise<void> {
		if (!sending) return;
		const { text } = sending;
		const server = currentServer(), account = get(currentUser)?.id;
		const waiting = get(composerHandoff);
		if (waiting) dismissComposerHandoff(waiting.id);
		try { stageComposerHandoff(channelId, text, () => currentServer() === server && get(currentUser)?.id === account); }
		catch (problem) { console.warn('[map] the spot did not reach the message box', problem); toast($_('street_map.not_in_chat'), { tone: 'error' }); return; }
		sending = null;
		if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
		openChannel(channelId);
	}
	/** Other maps get a name only when the map itself has it there, never one somebody gave. */
	const placesOf = (from: Card) => elsewhere({ ...spotOf(from), name: from.kind ? from.sign ?? from.name : '' }, navigator.userAgent, isTauriRuntime()).map(({ id, href }) => ({
		id, label: $_(`street_map.on_${id}`), icon: 'externalLink' as const, keepCase: true,
		// A phone's own map app takes `geo:` from the page itself; a new tab would stay empty.
		onSelect: () => { if (href.startsWith('geo:')) window.location.href = href; else thingWorld().newTab(href); }
	}));

	/** Another map may be open beside this one: what it kept meanwhile stays. */
	function changePins(change: (now: MapWaypoint[]) => MapWaypoint[]): boolean {
		const next = change(keptPins());
		if (!keepPins(next)) { toast($_('map_stage.save_failed'), { tone: 'error' }); return false; }
		pins = next;
		updatePins();
		return true;
	}
	const pinsFull = () => toast($_('street_map.pins_full', { values: { count: MAX_PINS } }), { tone: 'error' });
	const listsFull = () => toast($_('street_map.lists_full', { values: { count: MAX_LISTS } }), { tone: 'error' });
	/** The pin of this spot, a new one if there was none. */
	function keep(from: Card): MapWaypoint | null {
		const kept = pinAt(from);
		if (kept) return kept;
		if (pins.length >= MAX_PINS) { pinsFull(); return null; }
		const pin: MapWaypoint = { id: crypto.randomUUID(), name: wordsFor(from), latitude: from.latitude, longitude: from.longitude, height: 0 };
		if (!changePins((now) => [...now, pin])) return null;
		if (card === from) card = { ...from, pin: pin.id };
		return pin;
	}
	function saveForMe(from: Card): void { if (keep(from)) toast($_('street_map.saved')); }
	function removePin(pin: MapWaypoint): void {
		if (!changePins((now) => now.filter(({ id }) => id !== pin.id))) return;
		if (card?.pin === pin.id) show(null);
		toast($_('street_map.pin_gone'), { action: $_('settings_cmd.undo'), onAction: () => { if (keptPins().length < MAX_PINS) changePins((now) => [...now, pin]); else pinsFull(); } });
	}
	async function renamePin(pin: MapWaypoint): Promise<void> {
		const name = (await askText({ title: $_('street_map.pin_name'), value: pin.name, maxLength: 80, confirm: $_('common.save'), cancel: $_('common.cancel') }))?.trim();
		if (!name) return;
		if (!changePins((now) => now.map((one) => (one.id === pin.id ? { ...one, name } : one)))) return;
		// Its sign stays what other maps are asked for; the given name stays here.
		if (card && pinAt(card)?.id === pin.id) card = { ...card, name, sign: card.sign ?? card.name, local: card.local || (card.kind ? card.name : '') };
	}
	/** Only the 3D view shows it: how high the pin stands over the ground. */
	async function liftPin(pin: MapWaypoint): Promise<void> {
		const height = Number((await askText({ title: $_('map_stage.height'), value: String(pin.height), maxLength: 5, confirm: $_('common.save'), cancel: $_('common.cancel') }))?.replace(',', '.') ?? NaN);
		if (Number.isFinite(height)) changePins((now) => now.map((one) => (one.id === pin.id ? { ...one, height: Math.min(500, Math.max(0, height)) } : one)));
	}

	// ---- lists ----
	function changeLists(change: (now: SpotList[]) => SpotList[]): boolean {
		const next = change(keptLists());
		if (!keepLists(next)) { toast($_('map_stage.save_failed'), { tone: 'error' }); return false; }
		lists = next;
		return true;
	}
	const changeList = (id: string, change: (now: SpotList) => SpotList): boolean => changeLists((now) => now.map((one) => (one.id === id ? change(one) : one)));
	async function newList(from?: Card): Promise<void> {
		if (lists.length >= MAX_LISTS) { listsFull(); return; }
		const name = (await askText({ title: $_('street_map.list_name'), maxLength: 80, confirm: $_('street_map.make_list'), cancel: $_('common.cancel') }))?.trim();
		if (!name) return;
		const pin = from && keep(from);
		if (from && !pin) return;
		const made: SpotList = { id: crypto.randomUUID(), name, pins: pin ? [pin.id] : [] };
		if (changeLists((now) => [...now, made])) void openList(made);
	}
	async function openList(one: SpotList): Promise<void> {
		endQuestion(); show(null);
		closePanel(); measuring = null; openedList = one.id;
		await tick();
		showAll(spotsOf(one, pins));
	}
	/** So that every spot is on the map, beside the card and not under it. */
	function showAll(spots: On[]): void {
		if (!map || !spots.length) return;
		if (spots.length === 1) return go({ ...spots[0], zoom: Math.max(CLOSE_ZOOM, map.getZoom()) });
		const line = asLine(spots), of = (at: 0 | 1, pick: typeof Math.min) => pick(...line.map((one) => one[at]));
		const beside = stageWidth > 900;
		const view = map.cameraForBounds([[of(0, Math.min), of(1, Math.min)], [of(0, Math.max), of(1, Math.max)]], { maxZoom: 17, padding: { top: 76, right: 64, bottom: beside ? 40 : Math.min(cardHeight, stageHeight / 2) + 24, left: beside ? 400 : 32 } });
		const middle = view?.center as { lng: number; lat: number } | undefined;
		if (middle && view?.zoom !== undefined) go({ latitude: middle.lat, longitude: middle.lng, zoom: view.zoom });
	}
	function addTo(one: SpotList, from: Card): void {
		const pin = keep(from);
		if (!pin || !changeList(one.id, (now) => withSpot(now, pin.id, pins))) return;
		if (one.id === openedList) show(null);
		else toast($_('street_map.added_to', { values: { name: one.name } }));
	}
	const takeOut = (one: SpotList, pin: string): void => { keepFocus(); changeList(one.id, (now) => ({ ...now, pins: now.pins.filter((id) => id !== pin) })); };
	async function renameList(one: SpotList): Promise<void> {
		const name = (await askText({ title: $_('street_map.list_name'), value: one.name, maxLength: 80, confirm: $_('common.save'), cancel: $_('common.cancel') }))?.trim();
		if (name) changeList(one.id, (now) => ({ ...now, name }));
	}
	function removeList(one: SpotList): void {
		const at = lists.findIndex(({ id }) => id === one.id);
		if (!changeLists((now) => now.filter(({ id }) => id !== one.id))) return;
		if (openedList === one.id) closeList();
		toast($_('street_map.list_gone'), { action: $_('settings_cmd.undo'), onAction: () => { if (keptLists().length < MAX_LISTS) changeLists((now) => now.toSpliced(Math.max(0, at), 0, one)); else listsFull(); } });
	}
	function closeList(): void { keepFocus(); openedList = ''; }
	const listThing = (one: SpotList): Thing => ({
		kind: 'spot_list', title: one.name,
		actions: () => ({
			...(one.id === openedList ? {} : { open: () => openList(one) }),
			...(spotsOf(one, pins).length ? { share: { label: $_('street_map.put_in_chat'), icon: 'chat' as const, run: () => listInChat(one) } } : {}),
			rename: () => renameList(one),
			remove: { label: $_('street_map.delete_list'), asks: 'undo', run: () => removeList(one) }
		})
	});
	const listItems = $derived(!card ? [] : [
		...lists.map((one) => ({
			id: one.id, label: one.name, keepCase: true, role: 'menuitemcheckbox' as const, checked: inLists.includes(one),
			onSelect: () => { if (!card) return; if (pinOfCard && inLists.includes(one)) takeOut(one, pinOfCard.id); else addTo(one, card); }
		})),
		{ id: 'new-list', label: $_('street_map.new_list'), icon: 'plus' as const, onSelect: () => { if (card) void newList(card); } }
	]);

	// ---- measuring ----
	function measure(from?: On): void {
		endQuestion(); show(null);
		closePanel(); openedList = '';
		measuring = from ? [{ latitude: from.latitude, longitude: from.longitude }] : [];
	}
	function stopMeasuring(): void { keepFocus(); measuring = null; }
	function drawLine(spots: On[], dots: boolean): void {
		const source = map?.getSource('wabi-way') as GeoJSONSource | undefined;
		if (!source) return;
		const line = asLine(spots);
		source.setData({ type: 'FeatureCollection', features: [
			...(line.length > 1 ? [{ type: 'Feature' as const, properties: {}, geometry: { type: 'LineString' as const, coordinates: line } }] : []),
			...(dots ? line.map((coordinates) => ({ type: 'Feature' as const, properties: {}, geometry: { type: 'Point' as const, coordinates } })) : [])
		] });
	}
	$effect(() => { if (ready) drawLine(measuring ?? listSpots, measuring !== null); });

	// ---- finding ----
	let beat = $state(0);
	function openNamed({ metres: _unused, ...found }: Named): void {
		endQuestion();
		go({ ...found, zoom: AREA_ZOOM[found.kind] ?? Math.max(17, map?.getZoom() ?? 0) });
		// The map still looks up which street it is at.
		show({ ...found, of: 'spot', sent: true });
	}
	function find(typed: string): Section[] {
		const mine = pinsNamed(typed, pins);
		const own: Hit[] = [
			...(homeView && plain($_('street_map.is_home')).startsWith(plain(typed)) ? [{ id: 'home', title: $_('street_map.is_home'), hint: '', icon: 'home' as const, run: goHome }] : []),
			...mine.map((pin): Hit => ({ id: `pin-${pin.id}`, title: pin.name, hint: '', icon: 'pin', run: () => openPin(pin) })),
			...listsNamed(typed, lists, pins).map((one): Hit => ({ id: `list-${one.id}`, title: one.name, hint: $_('street_map.spots', { values: { count: spotsOf(one, pins).length } }), icon: 'listOrdered', run: () => void openList(one) }))
		];
		const wordsOf = (kind: string): string[] => [$_(`street_map.kinds.${kind}`), ...(ALSO.has(kind) ? $_(`street_map.also.${kind}`).split(', ') : [])];
		const here = map && ready ? namesHere(map, typed, language(), wordsOf)
			// A shop that is kept stands there once, as one's own.
			.filter((one) => !mine.some((pin) => pin.name === one.name && metresBetween(pin, one) < 25))
			.map((one): Hit => ({ id: `here-${one.name}-${one.kind}-${one.latitude.toFixed(5)}-${one.longitude.toFixed(5)}`, title: one.name, hint: `${$_(`street_map.kinds.${one.kind}`)} · ${farWords(one.metres, speech)}`, icon: 'map', run: () => openNamed(one) })) : [];
		const around = map && map.getZoom() >= 8 ? map.getCenter().wrap() : null;
		const away = searchElsewhere(typed, around && { latitude: around.lat, longitude: around.lng }).map(({ id, href }): Hit => ({ id, title: $_('street_map.look_on', { values: { name: $_(`street_map.on_${id}`) } }), hint: '', icon: 'externalLink', outside: true, run: () => thingWorld().newTab(href) }));
		return [{ id: 'own', label: $_('street_map.yours'), hits: own }, { id: 'here', label: $_('street_map.here'), hits: here }, { id: 'away', label: $_('street_map.open_elsewhere'), hits: away }].filter(({ hits }) => hits.length);
	}

	function actionsOf(from: Card, row = false): ThingActions {
		const kept = pinAt(from);
		return {
			...(row && kept ? { open: () => openPin(kept) } : {}),
			href: spotLink(spotOf(from), currentServer()),
			share: { label: $_('street_map.put_in_chat'), icon: 'chat', run: () => putInChat(from) },
			...(kept ? { rename: () => renamePin(kept) } : {}),
			own: [
				...(kept ? [] : [{ id: 'save-spot', label: $_('street_map.save_for_me'), icon: 'pin' as const, onSelect: () => saveForMe(from) }]),
				...(kept && tilted ? [{ id: 'lift-pin', label: $_('map_stage.height'), icon: 'arrowUpRight' as const, onSelect: () => void liftPin(kept) }] : []),
				{ id: 'measure', label: $_('street_map.measure_from'), icon: 'shapeLine' as const, onSelect: () => measure(from) },
				...(from.of === 'home'
					? [{ id: 'move-home', label: $_('street_map.move_home'), icon: 'home' as const, onSelect: () => ask('home') }]
					: [{ id: 'set-home', label: $_('street_map.home_is_here'), icon: 'home' as const, onSelect: () => setHome({ latitude: from.latitude, longitude: from.longitude, zoom: map?.getZoom() ?? CLOSE_ZOOM }) }]),
				...placesOf(from).map((place) => ({ ...place, label: $_('street_map.open_in', { values: { name: place.label } }) }))
			],
			remove: from.of === 'home' ? { label: $_('street_map.forget_home'), asks: 'undo', run: forgetHome }
				: kept ? { label: $_('street_map.remove_pin'), asks: 'undo', run: () => removePin(kept) } : undefined
		};
	}
	const pinThing = (pin: MapWaypoint): Thing => ({ kind: 'spot', title: pin.name, actions: () => actionsOf(cardOf(pin), true) });
	/** In a list a spot can also move, and leave it. */
	const stopThing = (one: SpotList, pin: MapWaypoint): Thing => ({
		kind: 'spot', title: pin.name,
		actions: () => {
			const actions = actionsOf(cardOf(pin), true), at = listSpots.indexOf(pin);
			return { ...actions, own: [
				...(at > 0 ? [{ id: 'earlier', label: $_('street_map.earlier'), icon: 'chevUp' as const, onSelect: () => { changeList(one.id, (now) => moved(now, pin.id, -1, pins)); } }] : []),
				...(at < listSpots.length - 1 ? [{ id: 'later', label: $_('street_map.later'), icon: 'chevDown' as const, onSelect: () => { changeList(one.id, (now) => moved(now, pin.id, 1, pins)); } }] : []),
				{ id: 'take-out', label: $_('street_map.take_out'), icon: 'minus' as const, onSelect: () => takeOut(one, pin.id) },
				...(actions.own ?? [])
			] };
		}
	});
	/** Where the finger, the mouse or the keyboard was when the menu, or a tab of its own, was asked for. */
	let pressed: { at: At; reach: number } | null = null;
	const notePress = (event: MouseEvent | TouchEvent): void => {
		const byKey = event.type === 'contextmenu' && (event as MouseEvent).button !== 2 && !event.ctrlKey && (event as PointerEvent).pointerType !== 'touch';
		const from = 'touches' in event ? event.touches[0] : byKey ? null : event;
		const box = host.getBoundingClientRect();
		pressed = { at: from ? { x: from.clientX - box.left, y: from.clientY - box.top } : { x: box.width / 2, y: box.height / 2 }, reach: 'touches' in event ? 14 : 6 };
	};
	/** MapLibre takes every right click for itself, so the menu opens before it sees one. A long press comes by `use:thing`. */
	function openMenu(event: MouseEvent): void {
		notePress(event);
		const byMouse = event.button === 2 || event.ctrlKey;
		if (tilted || (event as PointerEvent).pointerType === 'touch' || (byMouse && event.shiftKey)) return;
		const box = host.getBoundingClientRect(), from = document.activeElement;
		const at = byMouse ? { x: event.clientX, y: event.clientY } : { x: box.left + box.width / 2, y: box.top + box.height / 2 };
		if (!showThingMenu(underPointer, at, !byMouse && from instanceof HTMLElement && host.contains(from) ? from : null, host)) return;
		event.preventDefault();
		event.stopPropagation();
	}
	/** The same menu as everywhere: it is about the spot under the pointer, which gets its card too. */
	const underPointer: Thing = {
		kind: 'spot',
		get title() { return title; },
		actions: () => {
			if (!map || asking || measuring || !pressed) return {};
			tap(pressed.at, pressed.reach);
			return card ? actionsOf(card) : {};
		}
	};
	const ofCard = $derived<Thing | null>(card && { kind: 'spot', title, actions: () => actionsOf(card!) });

	// ---- pins ----
	function updatePins(): void {
		if (!map?.getSource('wabi-waypoints')) return;
		(map.getSource('wabi-waypoints') as GeoJSONSource).setData({ type: 'FeatureCollection', features: pins.map((pin) => ({ type: 'Feature', properties: { id: pin.id }, geometry: { type: 'Point', coordinates: [pin.longitude, pin.latitude] } })) });
		(map.getSource('wabi-waypoint-volumes') as GeoJSONSource).setData(waypointVolumes(pins));
		map.setLayoutProperty('wabi-waypoint-3d', 'visibility', tilted ? 'visible' : 'none');
		map.setLayoutProperty('wabi-waypoint-flat', 'visibility', tilted ? 'none' : 'visible');
	}

	// ---- how it looks ----
	function drawReach(): void {
		const source = map?.getSource('wabi-me') as GeoJSONSource | undefined;
		if (!source) return;
		const ring = me && me.accuracy > 15 ? Array.from({ length: 49 }, (_unused, n) => {
			const north = me!.accuracy / 111_320, turn = (n % 48) * Math.PI / 24;
			return [me!.longitude + Math.cos(turn) * north / Math.cos(me!.latitude * Math.PI / 180), me!.latitude + Math.sin(turn) * north];
		}) : null;
		source.setData({ type: 'FeatureCollection', features: ring ? [{ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [ring] } }] : [] });
	}
	function setView(immersive: boolean): void {
		tilted = immersive;
		if (!map) return;
		map.dragRotate[immersive ? 'enable' : 'disable']();
		map.touchZoomRotate[immersive ? 'enableRotation' : 'disableRotation']();
		map.easeTo({ pitch: immersive ? 55 : 0, bearing: immersive ? -25 : 0, duration: calm() ? 0 : 350 });
		updateBuildingOpacity();
		updatePins();
	}
	function navigate(event: KeyboardEvent): void {
		if ((event.target !== host && !(event.target instanceof HTMLCanvasElement)) || !map || event.altKey || event.ctrlKey || event.metaKey) return;
		const key = event.key.toLowerCase();
		if (key === 'enter') { event.preventDefault(); tap({ x: host.clientWidth / 2, y: host.clientHeight / 2 }, 14); return; }
		if (key === 'escape' && (asking || measuring || card || list)) { event.preventDefault(); event.stopPropagation(); if (asking) stopAsking(); else if (measuring) stopMeasuring(); else if (card) show(null); else closeList(); return; }
		if (!tilted) {
			// On the canvas MapLibre does this; here is where the keyboard stands after a card.
			const way: Record<string, [number, number]> = { arrowleft: [-100, 0], arrowright: [100, 0], arrowup: [0, -100], arrowdown: [0, 100] };
			if (event.target !== host) return;
			if (way[key]) map.panBy(way[key], { duration: calm() ? 0 : 200 });
			else if (key === '+' || key === '=') map.zoomIn();
			else if (key === '-') map.zoomOut();
			else return;
			event.preventDefault();
			return;
		}
		const step = event.shiftKey ? 90 : 35;
		const offsets: Record<string, [number, number]> = { w: [0, -step], s: [0, step], a: [-step, 0], d: [step, 0] };
		if (offsets[key]) { event.preventDefault(); map.panBy(offsets[key], { duration: 0 }); }
		else if (key === 'q' || key === 'e') { event.preventDefault(); map.setBearing(map.getBearing() + (key === 'q' ? -5 : 5)); }
		else if (key === 'escape') { event.preventDefault(); setView(false); }
	}
	function updateBuildingOpacity(): void {
		if (!map?.getStyle()?.layers) return;
		for (const layer of map.getStyle().layers) {
			if (layer.type === 'fill-extrusion' && layer.id !== 'wabi-waypoint-3d') map.setPaintProperty(layer.id, 'fill-extrusion-opacity', tilted ? buildingOpacity : 0);
		}
		try { localStorage.setItem('wabi:map-building-opacity:v1', String(buildingOpacity)); } catch { /* Keep the current view without persistence. */ }
	}
	function recolor(): void {
		if (!map) return;
		try { localStorage.setItem('wabi:map-palette:v1', palette); } catch { /* Rendering remains available without device storage. */ }
		paintLook(map, palette, tilted ? buildingOpacity : 0);
	}
	/** Our own layers, as soon as the map knows what it looks like. Its pieces may still be on their way. */
	function dress(): void {
		if (!map) return;
		const existing = map.getStyle().layers;
		if (!existing.some((layer) => layer.type === 'fill-extrusion')) {
			const building = existing.find((layer) => 'source-layer' in layer && layer['source-layer'] === 'building');
			if (building && 'source' in building) map.addLayer({ id: 'wabi-buildings', type: 'fill-extrusion', source: building.source as string, 'source-layer': 'building', minzoom: 14, paint: { 'fill-extrusion-color': LOOKS[palette].building, 'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 6], 'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0], 'fill-extrusion-opacity': 0 } }, existing.find((layer) => layer.type === 'symbol')?.id);
		}
		for (const id of ['wabi-me', 'wabi-way', 'wabi-waypoints', 'wabi-waypoint-volumes']) map.addSource(id, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
		map.addLayer({ id: 'wabi-me', type: 'fill', source: 'wabi-me', paint: { 'fill-color': '#2563eb', 'fill-opacity': 0.14 } });
		map.addLayer({ id: 'wabi-way-edge', type: 'line', source: 'wabi-way', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ffffff', 'line-width': 7, 'line-opacity': 0.9 } });
		map.addLayer({ id: 'wabi-way', type: 'line', source: 'wabi-way', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#2563eb', 'line-width': 3, 'line-dasharray': [0.1, 2] } });
		map.addLayer({ id: 'wabi-way-dots', type: 'circle', source: 'wabi-way', filter: ['==', ['geometry-type'], 'Point'], paint: { 'circle-radius': 6, 'circle-color': '#2563eb', 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2 } });
		map.addLayer({ id: 'wabi-waypoint-flat', type: 'circle', source: 'wabi-waypoints', paint: { 'circle-radius': 7, 'circle-color': '#f59e0b', 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2 } });
		map.addLayer({ id: 'wabi-waypoint-3d', type: 'fill-extrusion', source: 'wabi-waypoint-volumes', paint: { 'fill-extrusion-base': ['get', 'base'], 'fill-extrusion-height': ['get', 'top'], 'fill-extrusion-color': '#f59e0b', 'fill-extrusion-opacity': 0.95 } });
		updatePins(); recolor(); drawReach();
		ready = true; error = '';
		// A list that was opened before there was a map to show it on.
		if (list && !card && !asking) showAll(listSpots);
	}

	// ---- opening it ----
	function remember(): void {
		if (!map || glance) return;
		const { lng, lat } = map.getCenter().wrap();
		keepView({ latitude: lat, longitude: lng, zoom: map.getZoom() });
	}
	function openSpot(spot: MapSpot): void {
		endQuestion(); closePanel();
		go(spot);
		show({ latitude: spot.latitude, longitude: spot.longitude, name: spot.name, local: '', kind: '', near: '', of: 'spot', sent: true });
	}
	/** Every map on the screen gets to see it before it is gone. */
	const takeSpot = (spot: MapSpot): void => queueMicrotask(() => askedSpot.update((now) => (now === spot ? null : now)));
	let failed = false;
	/** The pieces that did not come, by their source. */
	const missing = new Map<string, Map<string, { x: number; y: number; z: number }>>();
	function noteMissing(event: object): void {
		const { sourceId, tile } = event as { sourceId?: string; tile?: { tileID?: { canonical: { x: number; y: number; z: number } } } };
		const piece = tile?.tileID?.canonical;
		if (!sourceId || !piece) return;
		if (!missing.has(sourceId)) missing.set(sourceId, new Map());
		missing.get(sourceId)!.set(`${piece.z}/${piece.x}/${piece.y}`, { x: piece.x, y: piece.y, z: piece.z });
	}
	let pause = 5000;
	let soon: ReturnType<typeof setTimeout> | undefined;
	/** A weak line never says that it is back: the map asks again by itself, more and more seldom. */
	function later(): void {
		if (soon) return;
		soon = setTimeout(() => { soon = undefined; if (error || holes) again(); }, pause);
		pause = Math.min(pause * 2, 120_000);
	}
	function again(): void {
		clearTimeout(soon); soon = undefined;
		if (!map) { void begin(); return; }
		// A look that never came has to go first, or MapLibre waits for it for ever.
		if (!ready) { map.setStyle(null); fetchStyle(map); return; }
		failed = false;
		const { sources, sprite } = map.getStyle();
		// The address of the pieces comes in a file of its own. Without it MapLibre takes the source for loaded and never asks again.
		for (const id of Object.keys(sources)) {
			const source = map.getSource(id) as VectorTileSource | undefined;
			if (source?.type === 'vector' && source.url && !source.tiles) source.setUrl(source.url);
		}
		if (sprite && !map.listImages().length) map.setSprite(sprite as string);
		// Only what is missing: a piece that is there and cannot come again would be gone.
		for (const [id, pieces] of missing) if (map.getSource(id)) map.refreshTiles(id, [...pieces.values()]);
		missing.clear();
		map.triggerRepaint();
	}

	onMount(() => {
		try { const stored = localStorage.getItem('wabi:map-palette:v1'); if (stored && Object.hasOwn(LOOKS, stored)) palette = stored; } catch { /* Use the default palette. */ }
		try { const value = Number(localStorage.getItem('wabi:map-building-opacity:v1') ?? '0.65'); if (Number.isFinite(value)) buildingOpacity = Math.min(1, Math.max(0, value)); } catch { /* Use the default translucency. */ }
		pins = keptPins();
		lists = keptLists();
		homeView = home();
		const place = latitude != null && longitude != null ? { latitude, longitude, zoom: 15 } : null;
		start = place ?? lastView() ?? homeView ?? start;
		if (!glance && !get(askedSpot) && !place && !lastView() && !homeView) ask('home');

		const slow = setTimeout(() => { if (!ready && !error) error = $_('map_stage.slow_loading'); }, 25_000);
		const stopWatching = watchOtherWindows();
		const online = () => { if (error || holes) again(); };
		window.addEventListener('online', online);
		void begin();
		return () => { gone = true; question += 1; clearTimeout(slow); clearTimeout(soon); stopWatching(); window.removeEventListener('online', online); resize?.disconnect(); map?.remove(); map = undefined; };
	});

	const fetchStyle = (of: VectorMap): unknown => of.setStyle(STYLE, { diff: false, transformStyle: (_before, style) => lighter(style, language()) });
	let gone = false, starting = false;
	let resize: ResizeObserver | undefined;
	async function begin(): Promise<void> {
		if (starting) return;
		starting = true;
		try {
			const maplibre = await import('maplibre-gl');
			if (gone) return;
			Marker = maplibre.Marker;
			const made = map = new maplibre.Map({ container: host, center: [start.longitude, start.latitude], zoom: start.zoom, pitch: 0, bearing: 0, maxPitch: 70, fadeDuration: 0, maxTileCacheSize: 64, attributionControl: { compact: true } });
			error = '';
			made.dragRotate.disable();
			made.touchZoomRotate.disableRotation();
			made.addControl(new maplibre.NavigationControl({ visualizePitch: true }), 'bottom-right');
			// Without it (an iPhone) MapLibre only lays the map over everything, and menus and questions open behind it.
			if (document.fullscreenEnabled) made.addControl(new maplibre.FullscreenControl({ container: host.parentElement! }), 'bottom-right');
			made.addControl({ onAdd: () => ownControls, onRemove: () => ownControls.remove() }, 'bottom-right');
			mark('home', found ?? homeView);
			mark('me', me);
			if (card) mark('spot', card.of === 'spot' || card.of === 'pin' ? card : null);
			made.on('style.load', dress);
			fetchStyle(made);
			made.on('click', (event) => tap(event.point, reachOf(event.originalEvent)));
			made.on('dblclick', () => { if (measuring) measuring = measuring.slice(0, -1); else if (!asking) show(null); });
			made.on('moveend', () => { if (!asking) remember(); });
			made.on('zoomend', () => { closer = made.getZoom() < HOME_ZOOM; });
			made.on('dataloading', () => { busy = true; });
			made.on('idle', () => { busy = false; if (!failed) { holes = false; pause = 5000; } beat += 1; learn(); });
			made.on('error', (event) => { failed = true; noteMissing(event); if (ready) holes = true; else error = $_('street_map.no_map'); later(); });
			resize = new ResizeObserver(() => map?.resize());
			resize.observe(host);
		} catch (problem) {
			if (gone) return;
			console.warn('[map] did not start', problem);
			// The line, or a device that cannot draw it: only the line gets better by itself.
			if (isFailedModuleLoad(problem)) { error = $_('street_map.no_map'); later(); } else error = $_('map_stage.could_not_start');
		} finally { starting = false; }
	}
	/** Another map beside this one, or in another window, may have changed home or the pins. */
	$effect(() => {
		if (!$changed) return;
		untrack(() => {
			const before = JSON.stringify(homeView), now = home();
			pins = keptPins();
			lists = keptLists();
			updatePins();
			if (JSON.stringify(now) === before) return;
			homeView = now;
			if (asking === 'home') endQuestion(); else mark('home', now);
			if (!now && card?.of === 'home') show(null);
		});
	});

	const place = $derived(latitude != null && longitude != null ? `${latitude},${longitude}` : '');
	$effect(() => { if (place) untrack(() => go({ latitude: latitude!, longitude: longitude!, zoom: 15 })); });
	// The card is there before the map is: what a friend sent can be read, and opened elsewhere, on any line.
	$effect(() => { const spot = $askedSpot; if (spot && !glance) untrack(() => { takeSpot(spot); openSpot(spot); }); });
	// On a narrow map the card lies over the foot of it: whatever it is about moves up, out from under it.
	const about = $derived(card ? `${card.latitude},${card.longitude}` : '');
	$effect(() => {
		if (!about || !cardHeight || stageWidth > 560) return;
		untrack(() => {
			if (!card || !map || map.isMoving()) return;
			const at = map.project([card.longitude, card.latitude]), floor = host.clientHeight - cardHeight - 32;
			if (at.y > floor && at.y < host.clientHeight) map.panBy([0, at.y - floor + 24], { duration: calm() ? 0 : 200 });
		});
	});
	/** Without a card only the town: the last view may be somebody's front door. */
	const standard = (): string => {
		const { latitude, longitude, zoom } = card && card.of !== 'home' && card.of !== 'me' ? spotOf(card) : { ...(lastView() ?? world()), zoom: 11 };
		const exact = zoom > 11 ? 5 : 1;
		return `https://www.openstreetmap.org/#map=${Math.round(zoom)}/${latitude.toFixed(exact)}/${longitude.toFixed(exact)}`;
	};
</script>

<div class="vector-stage" class:low={stageHeight > 0 && stageHeight < 480} bind:clientWidth={stageWidth} bind:clientHeight={stageHeight} style:--card-height={cardOpen ? `${cardHeight + 12}px` : '0px'} style:--card-room={cardOpen && stageWidth <= 800 ? `${cardHeight + 12}px` : '0px'}>
	<!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
	<div bind:this={host} class="map-host" class:asking={asking || measuring} tabindex="0" role="application" use:thing={tilted ? null : underPointer} oncontextmenucapture={openMenu} ontouchstartcapture={notePress} onmousedowncapture={notePress} onkeydown={navigate} aria-label={$_('map_stage.label')} aria-describedby={tilted ? 'map-navigation-help' : undefined}></div>
	<p class="sr-only" role="status">{asking ? [$_(asking === 'home' ? 'street_map.ask_home' : 'street_map.ask_me'), ...questionLines].filter(Boolean).join('. ') : measuring ? [measureTitle, ...measureLines].filter(Boolean).join('. ') : card ? [title, ...lines].filter(Boolean).join('. ') : list ? [list.name, ...listLines].filter(Boolean).join('. ') : ''}</p>
	<LoadLine active={busy && !error} label={$_('map_stage.loading_street')} style="position:absolute;inset:0 0 auto;z-index:4" />

	{#if !glance}
		<div class="map-bar">
			<MapSearch {find} {beat} note={$_(ready ? 'street_map.nothing_here' : 'street_map.not_loaded')} onopen={() => (panel = null)} onpick={() => host.focus({ preventScroll: true })} />
			<button type="button" class="w-btn w-btn--sm w-btn--quiet" aria-expanded={panel === 'saved'} onclick={() => (panel = panel === 'saved' ? null : 'saved')}>{$_('street_map.saved_spots')}</button>
			<button type="button" class="w-ibtn w-ibtn--sm" aria-expanded={panel === 'look'} aria-label={$_('street_map.tools')} title={$_('street_map.tools')} onclick={() => (panel = panel === 'look' ? null : 'look')}><Icon name="layers" size={18} /></button>
			{#if panel}
				<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
				<section class="map-drop" aria-label={$_(panel === 'saved' ? 'street_map.saved_spots' : 'street_map.tools')} onkeydown={(event) => { if (event.key !== 'Escape' || event.defaultPrevented) return; event.preventDefault(); event.stopPropagation(); panel = null; host.focus({ preventScroll: true }); }}>
					<div class="map-drop-rows">
						{#if panel === 'saved'}
							<SavedSpots {pins} {lists} language={speech} {pinThing} {listThing} onpin={openPin} onlist={(one) => void openList(one)} onnewlist={() => void newList()} />
						{:else}
							<div class="tools">
								<button type="button" class="w-btn w-btn--sm" onclick={() => measure()}>{$_('street_map.measure')}</button>
								<button type="button" class="w-btn w-btn--sm" aria-pressed={tilted} onclick={() => setView(!tilted)}>{tilted ? $_('map_stage.return_2d') : $_('map_stage.explore_3d')}</button>
								<Select label={$_('map_stage.style')} options={styles} bind:value={palette} onchange={recolor} />
								{#if tilted}<label class="building-control">{$_('map_stage.buildings')} <input class="w-range" aria-label={$_('map_stage.building_opacity')} type="range" min="0" max="1" step="0.05" bind:value={buildingOpacity} oninput={updateBuildingOpacity} /><output>{Math.round(buildingOpacity * 100)}%</output></label>{/if}
							</div>
						{/if}
					</div>
				</section>
			{/if}
		</div>
	{/if}

	<!-- MapLibre takes these out and puts them where they belong. -->
	<div hidden>
		<div bind:this={ownControls} class="maplibregl-ctrl maplibregl-ctrl-group own-controls">
			<button type="button" aria-label={$_('street_map.where_am_i')} title={$_('street_map.where_am_i')} onclick={() => void findMe()}><Icon name="pointer" size={18} /></button>
			<button type="button" aria-label={$_('street_map.is_home')} title={$_('street_map.is_home')} onclick={goHome}><Icon name="home" size={18} /></button>
		</div>
		<div bind:this={marks.spot} class="mark mark--spot" aria-hidden="true"><svg viewBox="0 0 30 38" width="30" height="38"><path d="M15 37C15 37 2 23 2 14a13 13 0 0 1 26 0c0 9-13 23-13 23z" /><circle cx="15" cy="14" r="4.5" /></svg></div>
		<!-- It lies on the map, so it takes the press before the map counts it too. A question wants the map's answer. -->
		<button bind:this={marks.home} type="button" class="mark mark--home" aria-label={$_('street_map.is_home')} onclickcapture={(event) => { if (asking) return; event.stopPropagation(); panel = null; if (measuring && homeView) measuring = [...measuring, { latitude: homeView.latitude, longitude: homeView.longitude }]; else goHome(); }}><Icon name="home" size={16} /></button>
		<div bind:this={marks.me} class="mark mark--me" aria-hidden="true"></div>
	</div>

	{#if tilted}<div id="map-navigation-help" class="navigation-help">{$_('map_stage.nav_help')}</div>{/if}
	{#if error || holes}
		<div class="map-status" role="status">
			<span>{error || $_('street_map.holes')}</span>
			<button type="button" class="w-btn w-btn--sm" onclick={again}>{$_('common.retry')}</button>
			{#if error}<a href={standard()} target="_blank" rel="noopener noreferrer">{$_('map_stage.open_standard')} ↗</a>{/if}
		</div>
	{/if}

	{#if asking}
		<StreetCard title={$_(asking === 'home' ? 'street_map.ask_home' : 'street_map.ask_me')} bind:height={cardHeight} onclose={stopAsking}
			lines={questionLines}>
			{#snippet actions()}
				{#if asking === 'home'}
					<button type="button" class="w-btn w-btn--sm w-btn--primary" disabled={!found} onclick={() => { if (found) setHome(found); }}>{$_('street_map.home_is_here')}</button>
					<button type="button" class="w-btn w-btn--sm" onclick={() => void findMe()}>{$_('street_map.where_am_i')}</button>
				{/if}
				<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={stopAsking}>{$_('street_map.not_now')}</button>
			{/snippet}
		</StreetCard>
	{:else if measuring}
		<StreetCard title={measureTitle} lines={measureLines} bind:height={cardHeight} onclose={stopMeasuring}>
			{#snippet actions()}
				<button type="button" class="w-btn w-btn--sm w-btn--primary" onclick={stopMeasuring}>{$_('street_map.done')}</button>
				<button type="button" class="w-btn w-btn--sm" disabled={!measuring?.length} onclick={() => { if (measuring) measuring = measuring.slice(0, -1); }}>{$_('street_map.take_back')}</button>
			{/snippet}
		</StreetCard>
	{:else if card}
		<StreetCard {title} {lines} bind:height={cardHeight} onclose={() => show(null)}>
			{#snippet dots()}{#if ofCard}<ThingDots thing={ofCard} />{/if}{/snippet}
			{#snippet actions()}
				{#if list && !inLists.includes(list)}<button type="button" class="w-btn w-btn--sm w-btn--primary" onclick={() => { if (card && list) addTo(list, card); }}>{$_('street_map.add_to', { values: { name: list.name } })}</button>{/if}
				<button type="button" class="w-btn w-btn--sm" class:w-btn--primary={!list || inLists.includes(list)} onclick={() => { if (card) putInChat(card); }}>{$_('street_map.put_in_chat')}</button>
				{#if pinOfCard}<Menu items={listItems} label={$_('street_map.lists')} heading={title} class="w-btn w-btn--sm">{$_('street_map.lists')}</Menu>
				{:else if !list}<button type="button" class="w-btn w-btn--sm" onclick={() => { if (card) saveForMe(card); }}>{$_('street_map.save_for_me')}</button>{/if}
				<Menu items={placesOf(card!)} label={$_('street_map.open_elsewhere')} heading={title} class="w-btn w-btn--sm">{$_('street_map.open_elsewhere')}</Menu>
			{/snippet}
		</StreetCard>
	{:else if list}
		<StreetCard title={list.name} lines={listLines} bind:height={cardHeight} onclose={closeList}>
			{#snippet dots()}{#if list}<ThingDots thing={listThing(list)} />{/if}{/snippet}
			{#snippet body()}
				{#if list && listSpots.length}<ol class="stops">
					{#each listSpots as pin, at (pin.id)}
						{@const menu = stopThing(list, pin)}
						<li use:thing={menu}><button type="button" class="stop" data-thing-link onclick={() => openPin(pin)}><span class="number">{at + 1}</span><span class="stop-name">{pin.name}</span>{#if at}<span class="far">{farWords(metresBetween(listSpots[at - 1], pin), speech)}</span>{/if}</button><ThingDots thing={menu} /></li>
					{/each}
				</ol>{/if}
			{/snippet}
			{#snippet actions()}
				{#if list && listSpots.length}
					<button type="button" class="w-btn w-btn--sm w-btn--primary" onclick={() => { if (list) listInChat(list); }}>{$_('street_map.put_in_chat')}</button>
					<button type="button" class="w-btn w-btn--sm" onclick={() => showAll(listSpots)}>{$_('street_map.show_all')}</button>
				{/if}
			{/snippet}
		</StreetCard>
	{/if}
</div>

{#if sending}
	<ChannelPickerDialog title={$_('street_map.put_in_chat')} what={sending.what} action={$_('street_map.put_in_chat')} first={$currentChannel} focusSearch={false} {nameOf} fits={(channel) => hasMessageBox(channel.type)} onpick={putInto} onclose={() => (sending = null)} />
{/if}
<style>
	.vector-stage {
		position: relative;
		flex: 1;
		height: 100%;
		min-height: 320px;
		background: var(--w-sink);
	}
	.map-host {
		position: absolute;
		inset: 0;
	}
	.map-host:focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: -2px;
	}
	/* One quiet bar over the map; everything else on it is a control of the kit. */
	.map-bar {
		position: absolute;
		inset-block-start: 12px;
		inset-inline-start: 12px;
		z-index: 4;
		display: flex;
		align-items: center;
		gap: 2px;
		box-sizing: border-box;
		width: min(440px, calc(100% - 24px));
		padding: 3px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: calc(var(--radius-md) + 3px);
		background: var(--w-bg);
	}
	.map-drop {
		position: absolute;
		inset-block-start: calc(100% + 8px);
		inset-inline: 0;
		box-sizing: border-box;
		padding: 8px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-lg);
		background: var(--w-lift);
		box-shadow: var(--w-shadow);
	}
	/* Scrolls inside the frame, as in the search. */
	.map-drop-rows {
		max-height: min(440px, 55dvh);
		overflow: auto;
		overscroll-behavior: contain;
	}
	.tools {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
		padding: 4px;
	}
	.stops {
		margin: 0 -6px;
		padding: 0;
		list-style: none;
	}
	.stops li {
		display: flex;
		align-items: center;
	}
	.stop {
		display: grid;
		flex: 1;
		grid-template-columns: 20px minmax(0, 1fr) auto;
		align-items: center;
		gap: 8px;
		min-width: 0;
		min-height: 36px;
		padding: 0 6px;
		border: 0;
		border-radius: var(--radius-md);
		background: none;
		color: var(--w-text);
		font: var(--w-t-ui);
		text-align: start;
		cursor: pointer;
	}
	.stop:hover {
		background: var(--w-raise);
	}
	.stop-name {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.number,
	.far {
		color: var(--w-mute);
		font: var(--w-t-mono);
	}
	.building-control {
		display: flex;
		align-items: center;
		gap: 8px;
		padding-inline: 8px;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.building-control input {
		width: 90px;
	}
	output {
		min-width: 36px;
		font: var(--w-t-mono);
		text-align: end;
	}
	.navigation-help,
	.map-status {
		position: absolute;
		inset-inline-start: 12px;
		padding: 8px 12px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-md);
		background: var(--w-bg);
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.navigation-help {
		/* Over the card and over two lines of the names of the map's makers, beside the buttons. */
		inset-block-end: calc(var(--card-height) + 24px + 44px * var(--w-fs, 1));
		max-width: calc(100% - 88px);
		pointer-events: none;
	}
	.map-status {
		inset-block-start: 60px;
		display: flex;
		flex-wrap: wrap;
		gap: 4px 12px;
		max-width: calc(100% - 24px);
	}
	.map-status a {
		color: var(--w-text);
		text-underline-offset: 3px;
	}

	/* MapLibre's own zoom, compass and fullscreen buttons, in the app's skin. */
	.vector-stage :global(.maplibregl-ctrl-group) {
		overflow: hidden;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-md);
		background: var(--w-bg);
		box-shadow: none;
	}
	.vector-stage :global(.maplibregl-ctrl-group button) {
		width: 32px;
		height: 32px;
	}
	.vector-stage :global(.maplibregl-ctrl-group button + button) {
		border-top: var(--w-bw) solid var(--w-line);
	}
	.vector-stage :global(.maplibregl-ctrl-group button:not(:disabled):hover) {
		background: var(--w-raise);
	}
	:global(:root:not([data-mode='light'])) .vector-stage :global(:is(.maplibregl-ctrl-icon, .maplibregl-ctrl-attrib-button)) {
		filter: invert(1);
	}
	.vector-stage :global(.maplibregl-ctrl-attrib) {
		border-radius: var(--radius-sm);
		background: var(--w-bg);
		color: var(--w-mute);
		font: var(--w-t-micro);
	}
	.vector-stage :global(.maplibregl-ctrl-attrib a) {
		color: var(--w-mute);
	}

	/* A card over the foot of a narrow map: the buttons and the names of the map's makers stand above it. */
	.vector-stage :global(.maplibregl-ctrl-bottom-right),
	.vector-stage :global(.maplibregl-ctrl-bottom-left) {
		inset-block-end: var(--card-room);
	}
	.map-host.asking :global(.maplibregl-canvas) {
		cursor: crosshair;
	}
	.own-controls button {
		display: grid;
		place-items: center;
		color: var(--w-text);
	}

	/* On the map itself: the same signs on every style of it, day or night. */
	.mark--spot svg {
		display: block;
		fill: #dc2626;
		stroke: #ffffff;
		stroke-width: 2;
	}
	.mark--spot circle {
		fill: #ffffff;
		stroke: none;
	}
	.mark--spot {
		pointer-events: none;
	}
	.mark--home {
		display: grid;
		place-items: center;
		width: 32px;
		height: 32px;
		padding: 0;
		border: 2px solid #ffffff;
		border-radius: 50%;
		background: #166534;
		color: #ffffff;
		cursor: pointer;
	}
	.mark--home:focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: 2px;
	}
	.mark--me {
		width: 16px;
		height: 16px;
		border: 3px solid #ffffff;
		border-radius: 50%;
		background: #2563eb;
		pointer-events: none;
	}

	/* Low, as in a panel beside the chat: the wheel, two fingers and + - zoom there too. */
	.vector-stage.low :global(.maplibregl-ctrl-group:not(.own-controls)) {
		display: none;
	}
	@media (pointer: coarse) {
		.stop {
			min-height: 44px;
		}
		.map-status {
			inset-block-start: 76px;
		}
		.vector-stage :global(.maplibregl-ctrl-group button) {
			width: 44px;
			height: 44px;
		}
		/* Two fingers zoom; the room is for the map. */
		.vector-stage :global(.maplibregl-ctrl-zoom-in),
		.vector-stage :global(.maplibregl-ctrl-zoom-out) {
			display: none;
		}
	}
</style>
