import { beforeEach, expect, test } from 'bun:test';

const items = new Map<string, string>();
Object.assign(globalThis, { localStorage: { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value) } });
const { keepPlace, lastPlace } = await import('./windowPlaces');

const HERE = 'https://a.example#7';
beforeEach(() => items.clear());

test('a window comes back as large as it was and where it stood, told one after the other', () => {
	expect(lastPlace(HERE, 'users')).toBeNull();
	keepPlace(HERE, 'users', { width: 240, height: 410 });
	keepPlace(HERE, 'users', { x: -1200, y: 30 });
	expect(lastPlace(HERE, 'users')).toEqual({ width: 240, height: 410, x: -1200, y: 30 });
	keepPlace(HERE, 'users', { width: 300, height: 500 });
	expect(lastPlace(HERE, 'users')).toEqual({ width: 300, height: 500, x: -1200, y: 30 });
	// A window that was only moved tells its size when it closes.
	keepPlace(HERE, 'dms', { x: 700, y: 200 });
	expect(lastPlace(HERE, 'dms')).toBeNull();
	keepPlace(HERE, 'dms', { width: 460, height: 720 });
	expect(lastPlace(HERE, 'dms')).toEqual({ width: 460, height: 720, x: 700, y: 200 });
});

test('every panel, account and server has its own', () => {
	keepPlace(HERE, 'channel:a', { width: 240, height: 410 });
	for (const [scope, panel] of [[HERE, 'channel:b'], ['https://a.example#8', 'channel:a'], ['https://b.example#7', 'channel:a']]) expect(lastPlace(scope, panel)).toBeNull();
});

test('something broken in the storage is nothing', () => {
	for (const broken of ['{', '{}', '[1,["a"],["https://a.example#7 users",{"width":"wide","height":3}]]', '[["https://a.example#7 users",null]]']) {
		items.set('wabi.panelWindows.v1', broken);
		expect(lastPlace(HERE, 'users')).toBeNull();
	}
	keepPlace(HERE, 'users', { width: 240, height: 410 });
	expect(lastPlace(HERE, 'users')).toEqual({ width: 240, height: 410 });
});

test('the ones used last are kept', () => {
	for (let i = 0; i < 70; i++) {
		keepPlace(HERE, `channel:${i}`, { width: 300, height: 300 });
		keepPlace(HERE, 'users', { width: 240, height: 410 });
	}
	expect([lastPlace(HERE, 'channel:0'), lastPlace(HERE, 'channel:69')?.width, lastPlace(HERE, 'users')?.width]).toEqual([null, 300, 240]);
});
