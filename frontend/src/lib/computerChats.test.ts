import { describe, expect, test } from 'bun:test';
import { answered, answerOf, groups, merge, inTurns, stillOurs, onTheWay, nothing, pickFor, question, type ChatPicks, type ComputerChat } from './computerChats';

const chat = (key: string, more: Partial<ComputerChat> = {}): ComputerChat => ({ key, title: key, project: 'Garden', machine: null, doing: 'finished', model: 'opus', by: 'claudeAgent', link: 'https://app.t3.codes/', updatedAtMillis: 1, ...more });
const list = (more = {}) => ({ id: 'L', seen: 1, whole: true, loaded: true, chats: [chat('a'), chat('b')], gone: [], away: [], ...more });
const said = (position: number, text: string) => ({ position, who: 'ai' as const, text, cut: false, atMillis: 1 });
const text = (more = {}) => ({ key: 'a', gone: false, loaded: true, reading: 'R', seen: 1, whole: true, messages: [said(2, 'Red')], earlier: true, ...more });

describe('the chats of a computer', () => {
	test('news goes into what is there, and the next question says what that is', () => {
		let data = merge(nothing(), { state: 'connected', list: list(), chat: text() }, 'a');
		expect(question(data, 'a')).toEqual({ list: { list: 'L', seen: 1 }, chat: { key: 'a', reading: 'R', seen: 1, earlier: false } });
		data = merge(data, { state: 'connected', list: list({ seen: 2, whole: false, chats: [chat('a', { title: 'New' })], gone: ['b'] }), chat: text({ seen: 2, whole: false, messages: [said(1, 'Seeds'), said(2, 'Green')], earlier: false }) }, 'a');
		expect(data.list.chats.map((row) => row.title)).toEqual(['New']);
		expect(data.text?.messages.map((message) => message.text)).toEqual(['Seeds', 'Green']);
		// Read anew on the server: nothing of the earlier reading is mixed in.
		data = merge(data, { state: 'connected', list: list({ whole: false, chats: [] }), chat: text({ reading: 'S' }) }, 'a');
		expect(data.text?.messages.map((message) => message.text)).toEqual(['Red']);
		data = merge(data, { state: 'connected', list: list({ id: 'M' }) }, 'a');
		expect(data.list.chats.length).toBe(2);
	});
	test('an answer about a chat that was left meanwhile is not shown', () => {
		const data = merge(nothing(), { state: 'connected', list: list(), chat: text() }, 'b');
		expect(data.text).toBeNull();
		expect(question(data, null)).toEqual({ list: { list: 'L', seen: 1 } });
	});
	test('an answer that was on its way while the page left and came back is not taken for the whole', () => {
		expect(merge(nothing(), { state: 'connected', list: list({ whole: false, chats: [chat('b')], seen: 7 }) }, null)).toEqual(nothing());
		const data = merge(nothing(), { state: 'connected', list: list(), chat: text({ whole: false, seen: 7 }) }, 'a');
		expect(question(data, 'a')).toMatchObject({ chat: { reading: null, seen: 0 } });
	});
	test('no computer, and one whose chat is gone', () => {
		expect(merge(merge(nothing(), { state: 'connected', list: list() }, null), { state: 'none' }, null).list.chats).toEqual([]);
		expect(merge(nothing(), { state: 'connected', list: list(), chat: { key: 'x', gone: true, loaded: false } }, 'x').text).toMatchObject({ gone: true, messages: [] });
	});
	test('who needs the person is on top, and every word of a search counts', () => {
		const all = [chat('old'), chat('new', { updatedAtMillis: 9 }), chat('asks', { doing: 'asks' }), chat('works', { doing: 'background', machine: 'Zephyr' }), chat('broke', { doing: 'failed', updatedAtMillis: 5 })];
		expect(groups(all).map((group) => [group.id, group.chats.map((row) => row.key)])).toEqual([['needs_you', ['asks']], ['working', ['works']], ['resting', ['new', 'broke', 'old']]]);
		expect(groups(all, 'zephyr GARDEN').flatMap((group) => group.chats.map((row) => row.key))).toEqual(['works']);
	});
	test('words that were written here stand below the chat once, until they are in it', () => {
		const words = (own: string, stage: 'waiting' | 'sending' | 'refused') => ({ own, text: own, stage, why: null, atMillis: 1 });
		const data = merge(nothing(), { state: 'connected', list: list(), chat: text({ may: true, mine: [2], words: [words('a', 'waiting')] }) }, 'a');
		expect(data.text).toMatchObject({ may: true, mine: [2] });
		expect(onTheWay(data.text!.words, [words('a', 'sending'), words('b', 'sending')]).map((one) => [one.own, one.stage])).toEqual([['a', 'waiting'], ['b', 'sending']]);
		expect(onTheWay([words('a', 'refused')], [], ['a'])).toEqual([]);
		expect(onTheWay([{ own: 'a', text: '', stage: 'sent', why: null, atMillis: 1, arrived: true }], [words('a', 'sending')])).toEqual([]);
		// A server from before this says nothing of writing.
		expect(merge(nothing(), { state: 'connected', list: list(), chat: text() }, 'a').text).toMatchObject({ may: false, mine: [], words: [] });
	});
	test('only the week of a whole subscription is shown', () => {
		const window = (id: string, windowMinutes: number, leftPercent: number | null) => ({ id, windowMinutes, leftPercent, resetsAtMillis: null });
		const limits = [{ provider: 'claudeAgent', windows: [window('five_hour', 300, 10), window('seven_day_opus', 10080, 20), window('seven_day', 10080, 38.4)] }, { provider: 'codex', windows: [window('secondary', 10080, null)] }];
		expect(merge(nothing(), { state: 'connected', list: list(), limits }, null).left).toEqual([{ provider: 'claudeAgent', percent: 38 }]);
	});
});

test('words that wait for their turn do not go out in the name of whoever signs in meanwhile', async () => {
	let account = 1;
	let free = () => {};
	const went: string[] = [], turns = inTurns(() => { const mine = account; return () => mine === account; });
	turns.add('a', async () => { went.push('first'); await new Promise<void>((done) => { free = done; }); });
	turns.add('a', async () => { went.push('second'); });
	await Promise.resolve(); await Promise.resolve();
	account = 2;
	turns.clear();
	turns.add('a', async () => { went.push('of the next one'); });
	free();
	await new Promise((next) => setTimeout(next));
	expect(went).toEqual(['first', 'of the next one']);
});

test('a copy that Wabi took and does not know any more is not on its way for good', () => {
	const words = { own: 'x', text: 'Go on', stage: 'waiting' as const, why: null, atMillis: 1000, takenMillis: 2000 };
	expect(stillOurs([words], [{ own: 'x' }], 3000, 3000)).toEqual([]);
	expect(stillOurs([words], [], 1500, 3000)).toEqual([words]); // Asked before Wabi had them.
	expect(stillOurs([words], [], 3000, 3000)[0].stage).toBe('unsure'); // The server was restarted.
	expect(stillOurs([words], [], 5_000_000, 5_000_000)).toEqual([]); // Long over.
	const sending = { ...words, stage: 'sending' as const, takenMillis: undefined };
	expect(stillOurs([sending], [], 5_000_000, 5_000_000)).toEqual([sending]);
});

test('a growing answer is put together from its pieces', () => {
	const grows = (from: number, text: string, id = 1) => ({ id, from, text, doing: 'writing' as const });
	let data = merge(nothing(), { state: 'connected', list: list(), chat: text({ growing: grows(0, 'ถั่ว') }) }, 'a');
	expect(question(data, 'a')).toMatchObject({ chat: { grown: { id: 1, length: 4 } } });
	data = merge(data, { state: 'connected', list: list(), chat: text({ whole: false, messages: [], growing: grows(4, ' 🌱 peas') }) }, 'a');
	expect(data.text?.growing?.text).toBe('ถั่ว 🌱 peas');
	expect(question(data, 'a')).toMatchObject({ chat: { grown: { length: 11 } } });
	expect(merge(data, { state: 'connected', list: list(), chat: text({ growing: grows(5, 'x', 2) }) }, 'a').text?.growing).toBeNull();
	expect(merge(data, { state: 'connected', list: list(), chat: text() }, 'a').text?.growing).toBeNull();
	// Opened anew on the server: the same number there is another answer.
	expect(merge(data, { state: 'connected', list: list(), chat: text({ reading: 'another', growing: grows(5, 'x') }) }, 'a').text?.growing).toBeNull();
});

test('what a chat asks is answered as a whole, in words too', () => {
	const options = [{ label: 'Beans', about: '' }, { label: 'Peas', about: 'Green' }], ask = (id: string, more = {}) => ({ id, text: `${id}?`, options, several: false, least: 1, must: true, ...more });
	const one = ask('one'), many = ask('many', { several: true, least: 2 }), free = ask('free', { options: [], must: false }), form = { id: 'q', questions: [one, many, free] };
	expect(answerOf(form, {})).toBeNull();
	let picks: ChatPicks = { one: pickFor(one, pickFor(one, undefined, { label: 'Beans' }), { own: 'Corn' }), many: pickFor(many, undefined, { label: 'Peas' }) };
	expect(picks.one).toEqual({ picked: [], own: 'Corn' });
	expect(answerOf(form, picks)).toBeNull();
	picks = { ...picks, many: pickFor(many, picks.many, { label: 'Beans' }) };
	expect(answerOf(form, picks)).toEqual({ text: 'one?\n→ Corn\n\nmany?\n→ Beans, Peas', answer: { form: 'q', answers: { one: ['Corn'], many: ['Beans', 'Peas'] } } });
	expect(answerOf({ id: 'f', questions: [free] }, {})).toBeNull();
	// The questions come once, and then only their number.
	let data = merge(nothing(), { state: 'connected', list: list(), chat: text({ form: 'q', questions: [one] }) }, 'a');
	expect(question(data, 'a')).toMatchObject({ chat: { form: 'q' } });
	data = merge(data, { state: 'connected', list: list(), chat: text({ form: 'q', questions: null }) }, 'a');
	expect(data.text?.form?.questions).toHaveLength(1);
	expect(merge(data, { state: 'connected', list: list(), chat: text({ form: 'r', questions: null }) }, 'a').text?.form).toBeNull();
	const words = { own: 'x', text: '', stage: 'handed' as const, why: null, atMillis: 1, form: 'q' };
	expect([answered(form, [words]), answered(form, [{ ...words, stage: 'refused' }])]).toEqual([true, false]);
});
