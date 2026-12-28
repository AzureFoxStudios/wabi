import { expect, test } from 'bun:test';
import { percent, readAchievements, writeAchievement } from './achievements';
import { newBlock, newPage, readPage, writePage } from './model';

const icon = '8cddd631acb7f6438c486c05311743c81bb6c87c.jpg';
const one = { app: 2379780, id: 'BAL_01', game: 'Balatro', name: 'Ante Up!', text: 'Reach Ante 4', icon, rare: 896 };

test('an achievement survives the way to the server and back', () => {
	const page = { ...newPage(), blocks: [{ ...newBlock('badges'), achievements: readAchievements([{ ...one, proof: 'ab' }], 12) }] };
	const wire = writePage(page) as { blocks: { achievements: unknown[] }[] };
	expect(wire.blocks[0].achievements).toEqual([{ ...one, proof: 'ab' }]);
	expect(readPage({ ...wire, rev: 'a', blocks: [{ type: 'badges', achievements: [one] }] })!.blocks[0].achievements).toEqual([{ ...one, proof: '' }]);
	expect(writeAchievement({ ...one, text: '', icon: '', rare: null, proof: '' })).toEqual({ app: one.app, id: one.id, game: one.game, name: one.name });
});

test('what is not an achievement is left out, and only the badges block has them', () => {
	expect(readAchievements([null, 'x', {}, { ...one, app: -1 }, { ...one, name: '' }, one, one], 12)).toHaveLength(1);
	expect(readAchievements([{ ...one, icon: 'https://x.example/a.jpg', rare: 5000 }], 12)[0]).toMatchObject({ icon: '', rare: null });
	expect(readAchievements('x', 12)).toEqual([]);
	expect(readPage({ v: 1, rev: 'a', blocks: [{ type: 'about', text: 'x', achievements: [one] }] })!.blocks[0].achievements).toEqual([]);
});

test('how rare it is, in words', () => {
	expect([896, 41, 1000, 50, 0].map(percent)).toEqual(['89.6', '4.1', '100', '5', '0.1']);
});
