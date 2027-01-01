import { beforeEach, expect, mock, test } from 'bun:test';

let signOut = () => {};
mock.module('../authSession', () => ({ onAuthSessionCleared: (heard: () => void) => { signOut = heard; return () => {}; } }));
const { forgetCards, readCards } = await import('./cardReads');
type Card = Parameters<typeof made>[0] & ReturnType<typeof made>;

/** A project as the server has it. */
let project: ReturnType<typeof made>[] = [];
let asked: string[] = [];
let clock = 0;
let old = false;
function made({ taskId, ...more }: { taskId: string; status?: string; isArchived?: boolean; waitsOnTaskIds?: string[]; title?: string }) {
	clock++;
	return { taskId, title: taskId, status: 'todo', isArchived: false, createdAtMicros: clock, updatedAtMicros: clock, revision: 1, waitsOnTaskIds: [] as string[], ...more };
}
function change(taskId: string, more: Partial<Card>) {
	project = project.map((card) => (card.taskId === taskId ? { ...card, ...more, updatedAtMicros: ++clock, revision: card.revision + 1 } : card));
}
const closed = (id: string) => project.every((card) => card.taskId !== id || card.isArchived || card.status === 'done');
const sent = (card: Card) => ({
	...card,
	stillWaitingOn: card.waitsOnTaskIds.filter((id) => !closed(id)),
	waitedForBy: project.filter((other) => other.waitsOnTaskIds.includes(card.taskId) && !closed(other.taskId)).map((other) => other.taskId)
});
const whole = () => project.map(sent);
async function get(query: string): Promise<Response> {
	asked.push(query);
	const since = Number(query.split('=')[1]);
	if (!query || old) return Response.json({ tasks: whole() });
	return Response.json({
		onlyChanged: true, tasks: whole().filter((card) => card.updatedAtMicros > since),
		revisions: project.reduce((sum, card) => sum + card.revision, 0), times: project.reduce((sum, card) => sum + card.updatedAtMicros % 1e9, 0)
	});
}
const read = (account = 7, channel = 'stall') => readCards<Card>('https://one.test', account, channel, get);

beforeEach(() => {
	signOut();
	project = [made({ taskId: 'dig' }), made({ taskId: 'plant', waitsOnTaskIds: ['dig'] }), made({ taskId: 'water', waitsOnTaskIds: ['plant'] })];
	asked = []; old = false;
});

test('the first look reads all of them, the next ones only what is new', async () => {
	const first = (await read()).cards!;
	expect(first).toEqual(whole());
	expect((await read()).cards).toBe(first);
	change('water', { title: 'Water twice' });
	project.push(made({ taskId: 'weed' }));
	const now = (await read()).cards!;
	expect(now).toEqual(whole());
	expect(now[0]).toBe(first[0]);
	expect(asked).toEqual(['', '?changedSince=3', '?changedSince=3'].map((query) => query.replace('3', String(first[2].updatedAtMicros))));
});

test('a card that did not change says what it waits for now', async () => {
	await read();
	change('dig', { status: 'done' });
	expect((await read()).cards).toEqual(whole());
	change('water', { waitsOnTaskIds: [] });
	expect((await read()).cards).toEqual(whole());
	change('plant', { isArchived: true });
	change('dig', { status: 'todo' });
	const cards = (await read()).cards!;
	expect(cards).toEqual(whole());
	expect(asked.filter((query) => !query)).toHaveLength(1);
});

test('a change that was missed is noticed, and everything is read once more', async () => {
	await read();
	project[0] = { ...project[0], title: 'Dig deeper', revision: 2 };
	expect((await read()).cards).toEqual(whole());
	expect(asked).toHaveLength(3);
	expect(asked[2]).toBe('');
	project = project.slice(1);
	expect((await read()).cards).toEqual(whole());
});

test('a backup that was put back is noticed even when the clock was wrong as well', async () => {
	const backup = project;
	change('dig', { title: 'Dig deeper' });
	await read();
	// Back to the backup, and then another card changes before the time of the change that was lost.
	const late = clock;
	project = backup;
	clock = late - 1;
	change('plant', { title: 'Plant twice' });
	clock = late;
	expect((await read()).cards).toEqual(whole());
});

test('who asks for all of it gets all of it', async () => {
	await read();
	forgetCards('https://one.test', 7, 'stall');
	await read();
	expect(asked).toEqual(['', '']);
});

test('an older server sends everything each time', async () => {
	old = true;
	await read();
	change('dig', { status: 'done' });
	expect((await read()).cards).toEqual(whole());
	expect(asked).toHaveLength(2);
});

test('what was read belongs to one account in one project, and only until it signs out or is refused', async () => {
	await read();
	await read(8);
	await read(7, 'roof');
	expect(asked).toEqual(['', '', '']);
	signOut();
	await read();
	expect(asked.at(-1)).toBe('');
	const refused = await readCards('https://one.test', 7, 'stall', async () => new Response('{}', { status: 403 }));
	expect([refused.cards, refused.response.status]).toEqual([null, 403]);
	await read();
	expect(asked.at(-1)).toBe('');
	// Too busy, or a proxy without its server: that is no refusal.
	for (const status of [429, 502, 503]) expect((await readCards('https://one.test', 7, 'stall', async () => new Response('', { status }))).cards).toBeNull();
	await read();
	expect(asked.at(-1)).toStartWith('?changedSince=');
});

test('what still comes in when somebody signs out is not kept', async () => {
	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
	const reading = readCards<Card>('https://one.test', 7, 'stall', async () => new Response(readable));
	signOut();
	const writer = writable.getWriter();
	void writer.write(new TextEncoder().encode(JSON.stringify({ tasks: whole() }))).then(() => writer.close());
	expect((await reading).cards).toHaveLength(3);
	await read();
	expect(asked).toEqual(['']);
});

test('many small projects all stay, and of big ones the last four', async () => {
	for (let at = 0; at < 9; at++) await read(7, `small ${at}`);
	await read(7, 'small 0');
	expect(asked.at(-1)).toStartWith('?changedSince=');
	project = Array.from({ length: 1000 }, (_, at) => made({ taskId: `card ${at}` }));
	for (let at = 0; at < 5; at++) await read(7, `big ${at}`);
	await read(7, 'big 1');
	expect(asked.at(-1)).toStartWith('?changedSince=');
	await read(7, 'big 0');
	expect(asked.at(-1)).toBe('');
});

test('an answer nobody can read is no empty project', async () => {
	expect((await readCards('https://one.test', 7, 'stall', async () => Response.json({}))).cards).toBeNull();
});
