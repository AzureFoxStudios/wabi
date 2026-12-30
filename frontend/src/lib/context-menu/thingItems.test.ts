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

	test('what only a setting blocks is grey, says why, and does nothing', () => {
		const [row] = buildThingMenu({ download: { run, off: 'Turned off by the owner' } }, world());
		expect(row).toMatchObject({ disabled: true, hint: 'Turned off by the owner' });
		expect(row.onSelect).toBeUndefined();
	});

	test('the desktop app says "browser", and no address of the closed tunnel is handed out', () => {
		expect(buildThingMenu({ href: 'https://wabi.example/x' }, world({ desktop: true }))[0].label).toBe('thing_menu.open_browser');
		expect(buildThingMenu({ href: 'http://127.0.0.1:1/x', open: run }, world({ outside: () => null })).map((row) => row.id)).toEqual(['open']);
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
