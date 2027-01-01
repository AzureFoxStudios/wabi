/**
 * One of every kind of thing on an empty page, for `scripts/right-click-browser-smoke.mjs`. The app
 * itself never loads this. A new kind in things.ts is a type error here until it has a place to stand.
 */
import { mount, unmount, type Component } from 'svelte';
import { get } from 'svelte/store';
import type { Channel } from '$lib/socket-types';
import type { ThingKind } from './things';

export interface Rooms { wiki: string; forum: string; project: string; lore: string }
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
