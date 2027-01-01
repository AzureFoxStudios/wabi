import { expect, test } from 'bun:test';
import { changeOne } from './utils';

const opened = { id: 'a', title: 'Tiles', description: 'grey', updatedAt: 1 };
test('without a form only the given fields change', () => {
	expect(changeOne([opened, { ...opened, id: 'b' }], 'a', { title: 'Floor' }).map(({ title }) => title)).toEqual(['Floor', 'Tiles']);
	expect(changeOne([], 'a', { title: 'Floor' })).toEqual([]);
});
test('a form goes onto what another window saved since', () => {
	const [now] = changeOne([{ ...opened, title: 'Tiles, two boxes', description: 'grey, matt' }], 'a', { description: 'grey, from Ben' }, opened);
	expect(now).toMatchObject({ title: 'Tiles, two boxes', description: 'grey, matt\n\ngrey, from Ben' });
});
test('what another window removed stays when somebody has just written in it', () => {
	expect(changeOne([], 'a', { title: 'Floor' }, opened)).toEqual([{ ...opened, title: 'Floor' }]);
	expect(changeOne([], 'a', { title: 'Tiles', updatedAt: 9 }, opened)).toEqual([]);
});
