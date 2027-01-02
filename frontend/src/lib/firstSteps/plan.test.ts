import { expect, test } from 'bun:test';
import { newRoom, noAnswers, startRooms, type Answers } from './answers';
import { blueprintOf, doorPolicy, forgetPlan, keepPlan, keptPlan, lacking, workLeft, worksOf } from './plan';

const answers = (what: Partial<Answers> = {}): Answers => ({ ...noAnswers(), name: 'Mia', handle: 'mia', place: ' Boat ', rooms: { friends: startRooms('friends', (word) => word) }, ...what });
const shelf = () => { const all = new Map<string, string>(); return { all, getItem: (key: string) => all.get(key) ?? null, setItem: (key: string, value: string) => { all.set(key, value); }, removeItem: (key: string) => { all.delete(key); } }; };

test('only what was asked for is made, and the door right after the account', () => {
	expect(worksOf(answers())).toEqual(['account', 'door', 'rooms']);
	expect(worksOf(answers({ rooms: { friends: [] } }))).toEqual(['account', 'door']);
	expect(worksOf(answers({ picture: 'data:image/png;base64,AA', rules: [{ id: 1, name: 'Be kind', more: '' }] }))).toEqual(['account', 'door', 'rooms', 'picture', 'rules']);
	expect(workLeft({ answers: answers(), done: ['account', 'door'] })).toEqual(['rooms']);
});
test('a channel in a folder is as closed as the folder, and nobody can take the role that opens it', () => {
	const plan = blueprintOf(answers({ rooms: { friends: [newRoom('text', 'hall'), newRoom('folder', 'Teachers', false, 'Teachers'), newRoom('text', ' staff ', true), newRoom('voice', 'yard')] } }));
	expect(plan.name).toBe('Boat');
	expect(plan.roles).toEqual([{ key: 'role-1', name: 'Teachers', selfAssignable: false, hidden: true }]);
	expect(plan.rooms).toEqual([
		{ key: 'room-1', kind: 'text', name: 'hall', access: { who: 'everyone' } },
		{ key: 'room-2', kind: 'folder', name: 'Teachers', access: { who: 'role', role: 'role-1' } },
		{ key: 'room-3', kind: 'text', name: 'staff', parent: 'room-2' },
		{ key: 'room-4', kind: 'voice', name: 'yard', access: { who: 'everyone' } }
	]);
});
test('guests only come through an open door', () => {
	expect(doorPolicy({ door: 'open', guests: true })).toMatchObject({ mode: 'open', allowRegister: true, allowGuest: true });
	expect(doorPolicy({ door: 'invite', guests: true })).toMatchObject({ mode: 'invite', allowRegister: true, allowGuest: false });
	expect(doorPolicy({ door: 'closed', guests: true })).toMatchObject({ mode: 'open', allowRegister: false, allowGuest: false });
});
test('a plan goes on after the browser was closed, for its own server', () => {
	const kept = shelf(), plan = { answers: answers(), done: ['account' as const], digest: 'abc' };
	keepPlan(kept, 'https://one', plan);
	const back = keptPlan(kept, 'https://one')!;
	expect([back.done, back.digest, back.answers.handle, workLeft(back)]).toEqual([['account'], 'abc', 'mia', ['door', 'rooms']]);
	expect(keptPlan(kept, 'https://two')).toBeNull();
	kept.setItem('wabi.firstSteps.plan:https://one', '{"done":"all"}');
	expect(keptPlan(kept, 'https://one')).toBeNull();
	forgetPlan(kept, 'https://one');
	expect(kept.all.size).toBe(0);
});
test('what they left out or did by hand is not made, and only what they left out is missing', () => {
	const plan = { answers: answers({ picture: 'data:image/png;base64,AA', rules: [{ id: 1, name: 'Be kind', more: '' }] }), done: ['account' as const], left: ['picture' as const], kept: ['door' as const] };
	expect(workLeft(plan)).toEqual(['rooms', 'rules']);
	expect(lacking(plan)).toEqual(['picture']);
	expect(lacking({ ...plan, done: ['account', 'rooms'], one: true })).toEqual(['rooms', 'picture']);
	expect(lacking({ answers: answers(), done: ['account', 'door', 'rooms'] })).toEqual([]);
	const kept = shelf();
	keepPlan(kept, 'https://one', { ...plan, one: true, invited: true, seen: true });
	expect(keptPlan(kept, 'https://one')).toMatchObject({ left: ['picture'], kept: ['door'], one: true, invited: true, seen: true });
});
