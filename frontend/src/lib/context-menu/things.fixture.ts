/**
 * One of every kind of thing on an empty page, for `scripts/right-click-browser-smoke.mjs`. The app
 * itself never loads this. A new kind in things.ts is a type error here until it has a place to stand.
 */
import { mount, unmount, type Component } from 'svelte';
import { get } from 'svelte/store';
import type { Channel } from '$lib/socket-types';
import type { ThingKind } from './things';

export interface Rooms { wiki: string; forum: string; project: string; lore: string; talk: string }
interface Shown { component: Promise<{ default: unknown }>; props?: Record<string, unknown>; at?: string }

const DOT = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const noon = () => new Date().setHours(12, 0, 0, 0);
const work = { kind: 'gallery_work' as const, id: 'w1', slug: 'a-heron', title: 'A heron', channelId: 'g1' };

const SHOWN: Record<ThingKind, (rooms: Rooms) => Shown | Promise<Shown>> = {
	file: ({ lore }) => files(lore),
	folder: ({ lore }) => files(lore),
	note: async () => {
		const [{ captureNotebookOwner }, { LocalNotebook }] = await Promise.all([import('$lib/notes/scope'), import('$lib/notes/db')]);
		const book = new LocalNotebook(await captureNotebookOwner());
		if (!(await book.list()).length) await book.create('Shopping', 'Milk and rice.');
		return { component: import('$lib/components/NotesWorkspace.svelte') };
	},
	wiki_page: ({ wiki }) => ({ component: import('$lib/components/WikiChannel.svelte'), props: { channelId: wiki }, at: '[role=treeitem]' }),
	thread: ({ forum }) => ({ component: import('$lib/components/ForumChannel.svelte'), props: { channelId: forum }, at: '[data-forum-row]' }),
	work: async () => {
		const { registerObjectRef } = await import('$lib/objectRefRegistry');
		const { buildShareRefText } = await import('$lib/shareToChannel');
		registerObjectRef(work);
		return { component: import('$lib/components/ForumBody.svelte'), props: { text: `Look at ${buildShareRefText(work)}` } };
	},
	event: planner(() => import('$lib/components/business/CalendarImpl.svelte')),
	day: planner(() => import('$lib/components/business/CalendarImpl.svelte')),
	task: planner(() => import('$lib/components/business/KanbanBoardImpl.svelte')),
	project: planner(() => import('$lib/components/business/ProjectsView.svelte')),
	day_entry: planner(() => import('$lib/components/business/DiaryView.svelte')),
	picture: planner(() => import('$lib/components/business/DiaryView.svelte')),
	card: ({ project }) => ({ component: import('$lib/components/business/SharedProjectBoard.svelte'), props: { channelId: project } }),
	room: async ({ wiki }) => {
		(await import('$lib/following')).followChannel(wiki);
		return { component: import('$lib/components/FollowingFeed.svelte') };
	},
	album: async ({ talk }) => {
		(await import('$lib/channelStore')).currentChannel.set(talk);
		return { component: import('$lib/components/media-albums/MediaAlbumsTabImpl.svelte') };
	},
	office_file: async () => {
		const { scope } = await workbook();
		const nothing = () => {};
		await import('$lib/workspaces/workspace.css');
		return { component: import('$lib/workspaces/ArtifactLibrary.svelte'), props: { scope, kind: 'sheets', label: 'Sheets', accept: '.csv', onopen: nothing, onnew: nothing, onimport: nothing } };
	},
	sheet: async () => ({ component: import('$lib/workspaces/sheets/SheetsGrid.svelte'), props: { session: await workbook() } }),
	cell: async () => ({ component: import('$lib/workspaces/sheets/SheetsGrid.svelte'), props: { session: await workbook() } }),
	chart: async () => ({ component: import('$lib/workspaces/sheets/SheetsGrid.svelte'), props: { session: await workbook() } }),
	call_tile: async () => {
		const nothing = () => {}, me = `user-${get((await import('$lib/presenceIdentity')).currentUser)?.dbUserId}`;
		return { component: import('$lib/components/CallParticipantTile.svelte'), props: {
			tile: { id: `avatar:${me}`, participantId: me, label: 'owner_fixture', kind: 'avatar', stream: null, isLocal: false },
			name: 'owner_fixture', person: { avatarUrl: null, color: undefined, initial: 'O' }, hero: false, isPinned: false, isSpeaking: false, isMuted: false, isAway: false, trouble: null, straight: null,
			onPin: nothing, presenterOverlayVisible: false, activePresenterOverlayTileId: '', presenterOverlayTool: 'pen', presenterOverlayColor: '#fff', presenterOverlayStrokeWidth: 2,
			presenterOverlayElements: [], onPresenterOverlayChange: nothing, onPresenterOverlayActivate: nothing
		} };
	},
	document: async () => {
		const reader = await import('$lib/readerWorkspace');
		reader.openReaderDocument('A long read', 'Once upon a time.');
		reader.clearReaderSelection();
		return { component: import('$lib/components/ReaderTabImpl.svelte') };
	},
	link: () => ({ component: import('$lib/components/LinkPreview.svelte'), props: { url: 'https://example.org/heron' } }),
	gif: () => ({ component: import('$lib/components/emoji/GifPicker.svelte') }),
	emote: () => ({
		component: import('$lib/components/emoji/EmojiGrid.svelte'),
		props: { emojis: [{ id: 'e1', name: 'wave', url: DOT, category: 'custom', isCustom: true }] }
	}),
	game: () => ({
		component: import('$lib/components/profile/GameShelf.svelte'),
		props: {
			userId: 2, own: false, room: 6, onask: () => {},
			draft: [{ key: 'steam:620', title: 'Portal 2', platform: 'PC', tags: [], note: '', rotation: false, favorite: false, invitations: true, visibility: 'server' }]
		}
	}),
	spot: async () => {
		// Home and a last view, or the map would ask for them first.
		const { keepView } = await import('$lib/addons/server-map/map/streetMemory');
		keepView({ latitude: 13.7563, longitude: 100.5018, zoom: 16 });
		return { component: import('$lib/addons/server-map/map/MapVectorStage.svelte'), at: ':has(.maplibregl-canvas)' };
	},
	spot_list: () => {
		const nothing = () => {};
		return { component: import('$lib/addons/server-map/map/SavedSpots.svelte'), props: {
			pins: [], lists: [{ id: 'l1', name: 'Lunch', pins: [] }], language: 'en', pinThing: nothing, onpin: nothing, onlist: nothing, onnewlist: nothing,
			listThing: () => ({ kind: 'spot_list', title: 'Lunch', actions: () => ({ open: nothing, share: { label: 'Put in chat', run: nothing }, rename: nothing, remove: { label: 'Delete list', asks: 'undo', run: nothing } }) })
		} };
	},
	invitation: async () => {
		const nothing = () => {};
		const { readInvitation } = await import('$lib/invitations');
		return { component: import('$lib/components/invitations/InvitationRow.svelte'), props: {
			one: readInvitation({ id: 'i1', state: 'waiting', expiresAt: noon() / 1000 + 86_400, uses: 1, used: 0, copy: 'ready', for: 'Mia', madeAt: noon() / 1000 - 3600, opened: 0 }),
			busy: false, copied: false, shown: null, noCopy: '', hasCard: () => false,
			oncopy: nothing, onshow: nothing, onchange: async () => true, ontakeback: nothing, onremove: nothing, onperson: nothing
		} };
	},
	place: async () => {
		const { placeThing } = await import('$lib/addons/server-map/map/placeThing');
		const nothing = () => {};
		return { component: import('$lib/addons/server-map/map/MapPlaceSidebar.svelte'), props: {
			placeMenu: (place: Parameters<typeof placeThing>[0]) => placeThing(place, { open: nothing, edit: nothing, remove: nothing }),
			variant: 'full', searchQuery: '', loading: false, loadError: '', canManagePlaces: true, activePlace: null, editorMode: 'view', normalizedQuery: '',
			visiblePlaces: [{ id: 'p1', slug: 'pier', name: 'The pier', aliases: [], lat: null, lon: null, mapRotation: 0, poiThemePreset: 'classic', mapLayers: [], pois: [], tags: [] }]
		} };
	}
};

let kept: Promise<import('$lib/workspaces/session').ArtifactSession> | undefined;
/** One workbook on this device, with two sheets and a chart. */
const workbook = () => (kept ??= (async () => {
	const [{ captureScope }, { createArtifact }, model, { addChart }] = await Promise.all([import('$lib/workspaces/bridge'), import('$lib/workspaces/session'), import('$lib/workspaces/sheets/model'), import('$lib/workspaces/sheets/charts')]);
	return createArtifact(await captureScope(), 'sheets', 'Budget', (doc) => {
		const data = doc.getMap('data');
		model.initialize(data);
		model.addSheet(data, 'Sheet 2', 20, 5);
		const { id, rows, columns } = model.snapshot(data).sheets[0];
		[['Rice', '12'], ['Milk', '8']].forEach((line, row) => line.forEach((words, column) => model.setCell(data, id, rows[row].id, columns[column].id, words, null)));
		addChart(data, id, { kind: 'bar', r0: rows[0].id, c0: columns[0].id, r1: rows[1].id, c1: columns[1].id }, null);
	});
})());

async function files(lore: string): Promise<Shown> {
	const { channels } = await import('$lib/channelStore');
	channels.update((all) => (all.some((room) => room.id === lore) ? all : [...all, { id: lore, name: 'files', type: 'lore' } as Channel]));
	return { component: import('$lib/components/FilesWorkspace.svelte') };
}

/** Everything of one's own Planner, on today. */
function planner(component: () => Promise<{ default: unknown }>) {
	return async (): Promise<Shown> => {
		const [store, projects, { plannerStorage }] = await Promise.all([import('$lib/business/store'), import('$lib/business/projectStore'), import('$lib/business/deviceStorage')]);
		// What is kept here comes first, or a second task would stand beside it.
		await new Promise<void>((resolve) => { const stop = plannerStorage.subscribe(({ loaded }) => { if (loaded) { queueMicrotask(() => stop()); resolve(); } }); });
		if (!get(store.todos).length) {
			store.addTodo({ title: 'Water the plants', status: 'todo', priority: 'medium', dueDate: noon(), createdBy: '1' } as Parameters<typeof store.addTodo>[0]);
			store.addCalendarEvent({ title: 'Dentist', startDate: noon(), allDay: true } as Parameters<typeof store.addCalendarEvent>[0]);
			store.addDiaryEntry({ date: noon(), content: 'Rain all day.', images: [DOT], isPrivate: false, createdBy: '1' } as Parameters<typeof store.addDiaryEntry>[0]);
			projects.addProject({ name: 'Garden', status: 'active', color: '#3ba55d' } as Parameters<typeof projects.addProject>[0]);
		}
		return { component: component() };
	};
}

let shown: Record<string, unknown> | undefined;

/** Puts the thing on the page, alone, and gives the selector to find it by. */
export async function showThing(kind: ThingKind, rooms: Rooms): Promise<string> {
	if (shown) await unmount(shown);
	let stage = document.querySelector<HTMLElement>('#things');
	if (!stage) {
		for (const node of document.body.children) if (node instanceof HTMLElement && !node.classList.contains('w-menu')) node.style.display = 'none';
		stage = document.body.appendChild(document.createElement('div'));
		stage.id = 'things';
		stage.style.cssText = 'position:fixed;inset:0;display:flex;flex-direction:column;overflow:auto;background:var(--w-bg)';
	}
	const { component, props, at = '' } = await SHOWN[kind](rooms);
	shown = mount((await component).default as Component<Record<string, unknown>>, { target: stage, props: props ?? {} });
	return `#things [data-thing="${kind}"]${at}`;
}
