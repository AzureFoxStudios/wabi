import { beforeEach, expect, mock, test } from 'bun:test';

let signOut = () => {};
mock.module('../authSession', () => ({ onAuthSessionCleared: (heard: () => void) => { signOut = heard; return () => {}; } }));
const { forgetCards, readCard, readCards, readTexts, withTexts } = await import('./cardReads');
type Card = Parameters<typeof made>[0] & ReturnType<typeof made>;

/** A project as the server has it. */
let project: ReturnType<typeof made>[] = [];
let asked: string[] = [];
let clock = 0;
let old = false;
function made({ taskId, ...more }: { taskId: string; status?: string; isArchived?: boolean; waitsOnTaskIds?: string[]; title?: string; description?: string; short?: unknown }) {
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
/** The list as a page asks for it: a finished card comes without its texts. */
const LIST = '?texts=open';
const light = ({ description, ...card }: ReturnType<typeof sent> & { description?: string }) => (card.status === 'done' ? { ...card, short: { start: description?.slice(0, 3) } } : { ...card, description });
async function get(query: string): Promise<Response> {
	asked.push(query);
	const since = Number(query.split('=')[1]);
	if (query === LIST || !query || old) return Response.json({ tasks: query && !old ? whole().map(light) : whole() });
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
	expect(asked).toEqual([LIST, '?changedSince=3', '?changedSince=3'].map((query) => query.replace('3', String(first[2].updatedAtMicros))));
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
	expect(asked.filter((query) => query === LIST)).toHaveLength(1);
});

test('a change that was missed is noticed, and everything is read once more', async () => {
	await read();
	project[0] = { ...project[0], title: 'Dig deeper', revision: 2 };
	expect((await read()).cards).toEqual(whole());
	expect(asked).toHaveLength(3);
	expect(asked[2]).toBe(LIST);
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
	expect(asked).toEqual([LIST, LIST]);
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
	expect(asked).toEqual([LIST, LIST, LIST]);
	signOut();
	await read();
	expect(asked.at(-1)).toBe(LIST);
	const refused = await readCards('https://one.test', 7, 'stall', async () => new Response('{}', { status: 403 }));
	expect([refused.cards, refused.response.status]).toEqual([null, 403]);
	await read();
	expect(asked.at(-1)).toBe(LIST);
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
	expect(asked).toEqual([LIST]);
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
	expect(asked.at(-1)).toBe(LIST);
});

test('an answer nobody can read is no empty project', async () => {
	expect((await readCards('https://one.test', 7, 'stall', async () => Response.json({}))).cards).toBeNull();
});

test('a finished card comes without its texts, and they stay once somebody has read them', async () => {
	project = [made({ taskId: 'dig', description: 'Dig it over' }), made({ taskId: 'old', status: 'done', description: 'Once upon a time' }), made({ taskId: 'older', status: 'done', description: 'Long ago' })];
	const text = (cards: Card[] | null, id: string) => (cards!.find((card) => card.taskId === id) as { description?: string }).description;
	const first = (await read()).cards!;
	expect([text(first, 'dig'), text(first, 'old'), first[1].short]).toEqual(['Dig it over', undefined, { start: 'Onc' }]);
	let single = 0;
	const one = (card: Card) => readCard<Card>('https://one.test', 7, 'stall', card, async () => (single++, whole().find(({ taskId }) => taskId === card.taskId)! as Card));
	expect(await one(first[1])).toEqual(whole()[1] as Card);
	await one(first[1]);
	expect(single).toBe(1);
	expect(text((await read()).cards, 'old')).toBe('Once upon a time');

	// Also after the whole list had to be read once more, unless somebody asked for everything anew.
	project[0] = { ...project[0], title: 'Dig deeper', revision: 2 };
	const again = (await read()).cards!;
	expect([asked.at(-1), again[0].title, text(again, 'old'), text(again, 'older')]).toEqual([LIST, 'Dig deeper', 'Once upon a time', undefined]);
	forgetCards('https://one.test', 7, 'stall');
	expect(text((await read()).cards, 'old')).toBeUndefined();

	// Another version than the one in the list is not put among them: the next look brings it, with all that belongs to it.
	change('old', { description: 'Twice upon a time' });
	const listed = (await readCards<Card>('https://one.test', 9, 'stall', get)).cards!;
	change('old', { description: 'Thrice' });
	expect(text([await readCard<Card>('https://one.test', 9, 'stall', listed[1], async () => whole()[1] as Card)], 'old')).toBe('Thrice');
	expect(withTexts(listed, whole() as Card[])).toEqual([listed[0], listed[1], whole()[2] as Card]);
});

test('for a search the texts of all cards come, and what changed meanwhile is not set back', async () => {
	project = [made({ taskId: 'dig', description: 'Dig it over' }), made({ taskId: 'old', status: 'done', description: 'Once upon a time' })];
	const first = (await read()).cards!;
	const all = (await readTexts<Card>('https://one.test', 7, 'stall', async () => {
		const before = whole();
		change('dig', { title: 'Dig deeper' });
		await read();
		return Response.json({ tasks: before });
	}))!;
	expect(withTexts(first, all)).toEqual(all);
	const now = (await read()).cards!;
	expect(now).toEqual(whole());
	expect(withTexts(now, all)).toBe(now);
	expect(asked.filter((query) => query === LIST)).toHaveLength(1);
	expect(await readTexts('https://one.test', 7, 'stall', async () => new Response('', { status: 503 }))).toBeNull();
});
