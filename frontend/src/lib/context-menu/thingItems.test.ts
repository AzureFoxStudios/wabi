import { describe, expect, test } from 'bun:test';
import { buildThingMenu, type ThingActions, type ThingWorld } from './thingItems';

const done: string[] = [];
const world = (over: Partial<ThingWorld> = {}): ThingWorld => ({
	t: (key) => key,
	desktop: false,
	outside: (href) => href,
	newTab: (href) => void done.push(`tab ${href}`),
	copy: (what) => void done.push(`copy ${what}`),
	ask: async () => true,
	...over
});
const run = () => {};
const arrangeOf = (rows: { id: string; type?: string }[]) => rows.map((row) => (row.type === 'separator' ? '|' : row.id)).join(' ');
const everything: ThingActions = {
	remove: { run, asks: 'itself' }, report: run, own: [{ id: 'own', label: 'Own' }], pin: { pinned: false, run }, move: run, rename: run, edit: run,
	download: run, share: run, copyText: 'words', copyPicture: run, beside: run, window: run, href: 'https://wabi.example/x', open: run
};

describe('the menu of a thing', () => {
	test('has one order, whatever order a place names its actions in', () => {
		expect(arrangeOf(buildThingMenu(everything, world()))).toBe(
			'open new-tab window beside | copy-link copy-picture copy-text share download | edit rename move pin own | report | remove'
		);
	});

	test('leaves out what a thing does not have, and no line stays over', () => {
		expect(arrangeOf(buildThingMenu({ open: run, remove: { run, asks: 'undo' } }, world()))).toBe('open | remove');
		expect(buildThingMenu({}, world())).toEqual([]);
	});

	test('a cell stands in a row and a column, and either can go: both at the end', () => {
		const rows = buildThingMenu({ remove: [{ run, asks: 'undo', label: 'Delete row' }, { run, asks: 'undo', label: 'Delete column' }], own: [{ id: 'cut', label: 'Cut' }] }, world());
		expect(arrangeOf(rows)).toBe('cut | remove remove-1');
		expect(rows.slice(2).every((row) => row.danger)).toBe(true);
	});

	test('what only a setting blocks is grey, says why, and does nothing', () => {
		const [row] = buildThingMenu({ download: { run, off: 'Turned off by the owner' } }, world());
		expect(row).toMatchObject({ disabled: true, hint: 'Turned off by the owner' });
		expect(row.onSelect).toBeUndefined();
	});

	test('the desktop app says "browser", and no address of the closed tunnel is handed out', () => {
		expect(buildThingMenu({ href: 'https://wabi.example/x' }, world({ desktop: true }))[0].label).toBe('thing_menu.open_browser');
		expect(buildThingMenu({ href: 'http://127.0.0.1:1/x', open: run }, world({ outside: () => null })).map((row) => row.id)).toEqual(['open']);
	});

	test('a stored picture opens in a tab without giving its address away, and the desktop app has no tabs', () => {
		expect(arrangeOf(buildThingMenu({ open: run, newTab: run }, world()))).toBe('open new-tab');
		expect(arrangeOf(buildThingMenu({ open: run, newTab: run }, world({ desktop: true })))).toBe('open');
	});

	test('a list to pick from has a heading, marks the one it is on, and picking that again does nothing', () => {
		const picked: string[] = [];
		const options = ['todo', 'done'].map((id) => ({ id, label: id, checked: id === 'todo', run: () => void picked.push(id) }));
		const rows = buildThingMenu({ open: run, choices: [{ id: 'lane', label: 'Move to', options }], remove: { run, asks: 'undo' } }, world());
		expect(arrangeOf(rows)).toBe('open | lane-heading lane-todo lane-done | remove');
		expect(rows[3]).toMatchObject({ role: 'menuitemradio', checked: true });
		rows[3].onSelect!();
		rows[4].onSelect!();
		expect(picked).toEqual(['done']);
		const [, , grey] = buildThingMenu({ open: run, choices: [{ id: 'lane', label: 'Move to', options, off: 'Read only' }] }, world()).slice(1);
		expect(grey).toMatchObject({ disabled: true, hint: 'Read only' });
		expect(arrangeOf(buildThingMenu({ open: run, choices: [{ id: 'lane', label: 'Move to', options: options.slice(1) }] }, world()))).toBe('open');
	});

	test('delete asks first, and No means no', async () => {
		let gone = 0;
		const remove = { ask: { title: 'Delete it?' }, run: () => void gone++ };
		const press = async (answer: boolean) => {
			buildThingMenu({ remove }, world({ ask: async () => answer }))[0].onSelect!();
			await Promise.resolve();
			await Promise.resolve();
		};
		await press(false);
		expect(gone).toBe(0);
		await press(true);
		expect(gone).toBe(1);
		expect(buildThingMenu({ remove }, world())[0].danger).toBe(true);
	});
});
