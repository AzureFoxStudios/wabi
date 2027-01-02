import { expect, test } from 'bun:test';
import { handleFits, handleOf, keepAnswers, keptAnswers, missing, noAnswers, PURPOSES, roomProblem, startRooms, newRoom } from './answers';

const shelf = () => { const all = new Map<string, string>(); return { all, getItem: (key: string) => all.get(key) ?? null, setItem: (key: string, value: string) => void all.set(key, value), removeItem: (key: string) => void all.delete(key) }; };

test('an @name comes from the name, and is asked for when the name has no letters for it', () => {
	expect([handleOf('Mia Stone'), handleOf('José 2'), handleOf('7even'), handleOf('สมชาย')]).toEqual(['miastone', 'jose2', 'even', '']);
	expect([handleFits('mia'), handleFits('m'), handleFits('')]).toEqual([true, false, false]);
});
test('what waits in the tab comes back, without the password and without nonsense', () => {
	const kept = shelf(), answers = { ...noAnswers(), step: 'check' as const, name: 'Mia', place: 'Boat', rooms: { school: startRooms('school', (word) => word) }, picture: 'data:image/webp;base64,AAAA' };
	keepAnswers(kept, 'https://one', answers);
	expect([...kept.all.values()].join('')).not.toContain('password"');
	const back = keptAnswers(kept, 'https://one')!;
	expect(back.rooms.school!.map(({ name, closedFor }) => [name, closedFor])).toContainEqual(['teachers', 'teachers']);
	expect({ ...back, rooms: {} }).toEqual({ ...answers, rooms: {} });
	expect(keptAnswers(kept, 'https://two')).toBeNull();
	kept.setItem('wabi.firstSteps:https://one', '{"step":"gone","door":5,"rooms":{"friends":[{"kind":"lore","name":7},null]},"picture":"javascript:1","rules":"x"}');
	expect(keptAnswers(kept, 'https://one')).toMatchObject({ step: 'hello', door: 'invite', picture: '', rules: [], rooms: { friends: [{ kind: 'text', name: '' }] } });
	kept.setItem('wabi.firstSteps:https://one', '{broken');
	expect(keptAnswers(kept, 'https://one')).toBeNull();
});
test('every start can be made as it is', () => {
	for (const purpose of PURPOSES) expect(roomProblem(startRooms(purpose, (word) => word))).toBeNull();
});
test('two rooms of one name: only where they would stand side by side', () => {
	const [a, folder, b, c] = [newRoom('text', 'General'), newRoom('folder', 'Talk'), newRoom('text', 'general', true), newRoom('text', 'GENERAL ')];
	expect(roomProblem([a, folder, b])).toBeNull();
	expect(roomProblem([a, folder, b, c])).toEqual({ id: c.id, why: 'twice' });
	expect(roomProblem([newRoom('voice', ' ')])?.why).toBe('empty');
});
test('each page says what it still needs', () => {
	const answers = { ...noAnswers(), name: 'M' };
	expect(missing('name', answers, [], '', '')).toBe('name');
	expect(missing('name', { ...answers, name: 'สมชาย' }, [], '', '')).toBe('handle');
	expect(missing('password', answers, [], 'short', 'short')).toBe('password');
	expect(missing('password', answers, [], 'lantern-hill', 'lantern')).toBe('again');
	expect(missing('place', answers, [], '', '')).toBe('place');
	expect(missing('rules', answers, [], '', '')).toBeNull();
});
test('what the server would refuse is said on its own page', () => {
	const answers = { ...noAnswers(), name: 'Mia', handle: 'mia', place: 'Boat' };
	expect(missing('name', { ...answers, name: 'Mia\u202Eaim' }, [], '', '')).toBe('name_hidden');
	expect(missing('name', { ...answers, name: '@Mia' }, [], '', '')).toBe('name_at');
	expect(missing('name', { ...answers, name: 'Mia 👩\u200D🚀' }, [], '', '')).toBeNull();
	expect(missing('place', { ...answers, place: 'Bo\u2066at' }, [], '', '')).toBe('place_hidden');
	expect(roomProblem([newRoom('text', 'ge\u202Dneral')])?.why).toBe('hidden');
	expect(missing('rooms', answers, [newRoom('folder', 'Talk')], '', '')).toBe('rooms_none');
	expect(missing('rules', { ...answers, left: ['Welcome to the boat'] }, [], '', '')).toBe('rules_left');
	// 72 bytes, whatever the letters are. 24 Thai ones are all that fits.
	expect(missing('password', answers, [], 'a'.repeat(72), 'a'.repeat(72))).toBeNull();
	expect(missing('password', answers, [], 'ก'.repeat(24), 'ก'.repeat(24))).toBeNull();
	expect(missing('password', answers, [], 'ก'.repeat(25), 'ก'.repeat(25))).toBe('password_most');
});
