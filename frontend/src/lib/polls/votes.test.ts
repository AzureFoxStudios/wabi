/** What somebody pressed last is what the server has in the end, however fast they press and whatever the line does. */
import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { get } from 'svelte/store';
import { back, channelMessages, kept as kept_, lose, ME, mine, moment, openPage, row, silence, told, until, waiting } from '../../../test/lineFixture';
import en from '../i18n/locales/en.json';
import { VOTE_IDS, pollIn, voteIndex } from './block';
import { picksOf, signsOf, votesOf } from './count';
import rules from './rule-examples.json';

const { groupMembership } = await import('../groupAccess');
const { getWabiDB } = await import('../wabidb');
const { closeRun, historyRun, openRun } = await import('../historyRuns');
const { openVotes, pressVote, votePatience } = await import('./votes');

type Line = Awaited<ReturnType<typeof openPage>>;
const patience = { ...votePatience };
const PEOPLE = [`user-${ME}`];
const poll = (more = '') => `\`\`\`poll\nWhen do we play?\n- Friday\n- Saturday\n- Sunday\n${more}\`\`\``;
/** A message with this poll, and the numbers this person has under it already. */
const asked = (numbers: number[] = [], text = poll()) => mine('m1', text, { reactions: Object.fromEntries(numbers.map((n) => [VOTE_IDS[n - 1], ['user-9', ...PEOPLE]])) });
const press = (number: number, id = 'm1') => pressVote('hall', id, number - 1);

const WAYS: Record<string, string> = { 'add-emoji-reaction': '+', 'remove-emoji-reaction': '-' };
/** What went out over this line, in order: `+2` puts somebody on the second answer. */
const went = (line: Line) => line.sent.flatMap(([event, data]) => (WAYS[event] ? [`${WAYS[event]}${(voteIndex(data.emojiId) ?? -1) + 1}`] : []));
const kept = () => waiting().map(({ type, payload }) => `${type === 'add-reaction' ? '+' : '-'}${(voteIndex(payload.emojiId) ?? -1) + 1}`);
const heard = new WeakMap<Line, number>();
/** The server takes everything that came so far, and tells everybody. True when there was something. */
function answers(line: Line): boolean {
	const from = heard.get(line) ?? 0;
	heard.set(line, line.sent.length);
	const fresh = line.sent.slice(from).filter(([event]) => WAYS[event]);
	for (const [event, { channelId, messageId, emojiId }] of fresh) line.receive(WAYS[event] === '+' ? 'emoji-reaction-added' : 'emoji-reaction-removed', { channelId, messageId, userId: ME, emojiId });
	return fresh.length > 0;
}
const settles = (line: Line) => { while (answers(line)); };
/** The numbers the server has for this person, and the ones the card marks. */
const there = (id = 'm1') => [...signsOf(row(id)?.reactions, PEOPLE).keys()].map((index) => index + 1).sort();
const marked = () => picksOf(pollIn(row('m1')!.text)!, votesOf(signsOf(row('m1')!.reactions, PEOPLE), get(openVotes).m1)).map((index) => index + 1);
afterEach(() => { Object.assign(votePatience, patience); setSystemTime(); channelMessages.set({}); });

test('two quick presses leave one vote, and it is the last one', async () => {
	const line = await openPage([asked()]);
	press(3);
	expect(marked()).toEqual([3]);
	press(1);
	expect(marked()).toEqual([1]);
	// The 3 is on its way. Taken back now it could arrive behind its own removal.
	expect(went(line)).toEqual(['+3', '+1']);
	settles(line);
	expect(went(line)).toEqual(['+3', '+1', '-3']);
	expect([there(), marked()]).toEqual([[1], [1]]);
	expect(get(openVotes)).toEqual({});
});

test('a press that is taken back before the server has answered leaves nothing', async () => {
	const line = await openPage([asked()]);
	press(3);
	press(3);
	expect(marked()).toEqual([]);
	settles(line);
	expect([there(), marked()]).toEqual([[], []]);
});

test('with several answers each press is for itself', async () => {
	const line = await openPage([asked([2], poll('several answers\n'))]);
	press(3);
	press(1);
	press(2);
	expect(marked()).toEqual([1, 3]);
	settles(line);
	expect(there()).toEqual([1, 3]);
});

test('a second vote that nobody sees goes as well, with a new vote and when it is taken back', async () => {
	let line = await openPage([asked([1, 2])]);
	expect(marked()).toEqual([1]);
	press(3);
	settles(line);
	expect(went(line)).toEqual(['+3', '-1', '-2']);
	expect(there()).toEqual([3]);

	line = await openPage([asked([1, 2])]);
	press(1);
	settles(line);
	expect([there(), marked()]).toEqual([[], []]);
});

test('without a line the last press waits alone, and goes out once', async () => {
	await openPage([asked([2])]);
	await lose();
	press(3);
	press(1);
	expect(marked()).toEqual([1]);
	await until(() => kept().join() === '+1,-2');
	expect(kept()).toEqual(['+1', '-2']);
	const line = await back();
	await until(() => went(line).length > 1);
	settles(line);
	await moment();
	expect(went(line)).toEqual(['+1', '-2']);
	expect([there(), marked(), kept()]).toEqual([[1], [1], []]);
	expect(get(openVotes)).toEqual({});
});

test('between two attempts to connect there is no socket at all, and the vote waits too', async () => {
	await openPage([asked()]);
	await lose();
	await silence();
	press(2);
	await until(() => kept().length > 0);
	expect(kept()).toEqual(['+2']);
});

test('back to what the server has, without a line: nothing waits any more', async () => {
	await openPage([asked([1])]);
	await lose();
	press(2);
	await until(() => kept().length === 2);
	press(1);
	press(1);
	press(1);
	await until(() => kept().length === 0);
	expect([kept(), marked()]).toEqual([[], [1]]);
});

test('the line drops while a vote is on its way: it goes out again', async () => {
	await openPage([asked()]);
	press(3);
	await lose();
	await until(() => kept().length > 0);
	expect([kept(), marked()]).toEqual([['+3'], [3]]);
	const line = await back();
	await until(() => went(line).length > 0);
	settles(line);
	expect(there()).toEqual([3]);
});

test('taken back while nobody knew whether it had arrived: when it did, it goes', async () => {
	Object.assign(votePatience, { look: 2, queue: 20 });
	await openPage([asked()]);
	press(3);
	await lose();
	press(3);
	expect(marked()).toEqual([]);
	await until(() => kept().length === 0);
	const line = await back();
	// The room comes with the vote that had arrived after all.
	line.receive('channel-messages', { channelId: 'hall', messages: [asked([3])] });
	await until(() => went(line).length > 0);
	settles(line);
	expect(went(line)).toEqual(['-3']);
	expect([there(), marked()]).toEqual([[], []]);
	await until(() => !get(openVotes).m1);
	expect(get(openVotes)).toEqual({});
});

test('the server refuses: the card shows again what the server has', async () => {
	const line = await openPage([asked([2])]);
	press(3);
	line.receive('reaction-error', { messageId: 'another', error: 'No' });
	expect(marked()).toEqual([3]);
	line.receive('reaction-error', { messageId: 'm1', error: 'You cannot react here' });
	expect(marked()).toEqual([2]);
	expect(get(openVotes)).toEqual({});
});

test('no answer at all: after a while the card does not pretend any more', async () => {
	votePatience.look = 2;
	votePatience.answer = 0;
	await openPage([asked([2])]);
	press(3);
	await until(() => !get(openVotes).m1);
	expect(marked()).toEqual([2]);
});

test('after the end no vote goes out, also when nobody has looked at the clock since', async () => {
	setSystemTime(new Date('2027-01-04T19:59:00Z'));
	const line = await openPage([asked([2], poll('ends: 2027-01-04T20:00Z\n'))]);
	setSystemTime(new Date('2027-01-04T20:00:00Z'));
	expect(press(3)).toBe(false);
	expect(went(line)).toEqual([]);
	expect(marked()).toEqual([2]);
	expect(told()).toEqual([en.delivery.poll_over]);
});

test('the shared examples: what is too late here is too late for the server (ai_polls.rs)', async () => {
	for (const { name, text, sign, now, late } of rules.votes) {
		setSystemTime(new Date(now));
		const line = await openPage([asked([], text)]);
		const answer = voteIndex(sign);
		if (answer !== null) pressVote('hall', 'm1', answer);
		expect(told(), name).toEqual(late ? [en.delivery.poll_over] : []);
		expect(went(line).length > 0, name).toBe(!late && answer !== null && answer < (pollIn(text)?.answers.length ?? 0));
		settles(line);
	}
});

test('a clock that is behind: the server says that the poll has ended, in the words of this person', async () => {
	const said: string[] = [];
	const { dispatchEvent } = window;
	window.dispatchEvent = (event) => { if (event.type === 'wabi-socket-error') said.push((event as CustomEvent).detail.message); return true; };
	const line = await openPage([asked([2])]);
	press(3);
	line.receive('reaction-error', { messageId: 'm1', code: 'poll_over', error: 'English.' });
	window.dispatchEvent = dispatchEvent;
	expect(said).toEqual([en.delivery.poll_over]);
	expect(marked()).toEqual([2]);
});

test('a vote that waited for the line until after the end stays here, and its writer hears of it', async () => {
	setSystemTime(new Date('2027-01-04T19:59:00Z'));
	await openPage([asked([2], poll('ends: 2027-01-04T20:00Z\n'))]);
	await lose();
	press(3);
	await until(() => kept().length === 2);
	setSystemTime(new Date('2027-01-04T20:00:30Z'));
	const line = await back();
	await until(() => kept().length === 0);
	expect(went(line)).toEqual([]);
	expect(marked()).toEqual([2]);
	expect(told()).toContain(en.delivery.poll_over);
});

test('a poll far back is only in the view that has read back, and its votes count the same', async () => {
	const line = await openPage();
	const key = historyRun('hall');
	openRun(key);
	channelMessages.set({ hall: [mine('m9', 'the latest')], [key]: [asked([1])] });
	expect(press(3)).toBe(true);
	while (answers(line));
	expect(went(line)).toEqual(['+3', '-1']);
	const old = get(channelMessages)[key][0];
	expect([...signsOf(old.reactions, PEOPLE).keys()]).toEqual([2]);
	closeRun(key);
});

test('two quick presses far back, and away before the answer: the first one does not stay', async () => {
	votePatience.queue = 10;
	const line = await openPage();
	const key = historyRun('hall');
	openRun(key);
	channelMessages.set({ hall: [mine('m9', 'the latest')], [key]: [asked()] });
	press(1);
	press(3);
	closeRun(key);
	channelMessages.update(({ [key]: _gone, ...rest }) => rest);
	expect(get(openVotes)).toEqual({});
	await until(() => went(line).length > 2);
	expect(went(line)).toEqual(['+1', '+3', '-1']);
});

test('what is no vote goes nowhere: no such answer, no poll, no message', async () => {
	const line = await openPage([asked(), mine('m2', 'soup?'), mine('optimistic:3', poll(), { deliveryState: 'sending' })]);
	expect([press(4), press(1, 'm2'), press(1, 'optimistic:3'), press(1, 'm8')]).toEqual([false, false, false, false]);
	expect(went(line)).toEqual([]);
});

/** The same page in another window: it shares the device and its queue, and nothing of its memory. */
let windows = 1;
const otherWindow = async () => await import(`./votes?window=${++windows}`) as typeof import('./votes');

test('two windows without a line: in a poll with one answer the later press counts, whichever window it was', async () => {
	for (const closed of [false, true]) {
		await openPage([asked()]);
		const other = await otherWindow();
		for (const patience of [votePatience, other.votePatience]) Object.assign(patience, { look: 2, queue: 20 });
		await lose();
		if (closed) await (getWabiDB() as any).enqueue({ scopeId: 'corechat', type: 'add-reaction', payload: { channelId: 'hall', messageId: 'm1', emojiId: VOTE_IDS[0] } });
		else press(1);
		await until(() => kept().join() === '+1');
		await moment();
		other.pressVote('hall', 'm1', 1);
		await until(() => kept().every((waits) => waits === '+2'));
		await moment();
		expect(new Set(kept())).toEqual(new Set(['+2']));
		expect(marked()).toEqual(closed ? [] : [2]);
		const line = await back();
		await until(() => went(line).length > 0);
		settles(line);
		// Longer than either window leaves the queue alone.
		await moment(90);
		settles(line);
		expect(went(line).filter((sign) => sign !== '+2')).toEqual([]);
		expect([there(), marked(), kept(), get(other.openVotes)]).toEqual([[2], [2], [], {}]);
	}
});

test('two windows without a line: with several answers the votes of both stay, and the later press on the same one counts', async () => {
	await openPage([asked([], poll('several answers\n'))]);
	const other = await otherWindow();
	for (const patience of [votePatience, other.votePatience]) Object.assign(patience, { look: 2, queue: 20 });
	await lose();
	press(1);
	press(3);
	await until(() => kept().length === 2);
	await moment();
	other.pressVote('hall', 'm1', 1);
	// Here the 3 is taken back. The other window has its own say on that one.
	press(3);
	await moment();
	other.pressVote('hall', 'm1', 2);
	await until(() => kept().length === 3);
	expect(kept().sort()).toEqual(['+1', '+2', '+3']);
	const line = await back();
	await until(() => went(line).length > 2);
	settles(line);
	await moment(90);
	settles(line);
	expect([there(), marked(), kept()]).toEqual([[1, 2, 3], [1, 2, 3], []]);
});

test('one window has the line, the other has lost it and votes later: only that vote is left', async () => {
	// What the first one sent is seen only with the room.
	Object.assign(votePatience, { look: 2, queue: 20 });
	await openPage([asked()]);
	await lose();
	press(2);
	await until(() => kept().length > 0);
	const line = await back();
	line.receive('channel-messages', { channelId: 'hall', messages: [asked([1])] });
	await until(() => went(line).length > 1);
	settles(line);
	await moment(60);
	expect(there()).toEqual([2]);
});

test('votes of another account, or on another server, wait on this device untouched', async () => {
	await openPage([asked()]);
	await lose();
	const waits = (id: string, realm: unknown[], n: number) => (kept_.set(`corechat:${id}`, { id, key: `corechat:${id}`, scopeId: 'corechat', type: 'add-reaction', status: 'pending', createdAt: 1, server: realm[0], authority: { realm: JSON.stringify(realm) }, payload: { channelId: 'hall', messageId: 'm1', emojiId: VOTE_IDS[n - 1] } }), id);
	const [server, account] = JSON.parse(groupMembership.realm()!);
	const theirs = [waits('a', [server, 'somebody else'], 1), waits('b', ['https://another.server', account], 2)];
	press(3);
	press(1);
	await until(() => kept().length === 3);
	await moment();
	expect(waiting().filter(({ id }) => theirs.includes(id)).map(({ payload }) => payload.emojiId)).toEqual([VOTE_IDS[0], VOTE_IDS[1]]);
	// They go out with their own account alone.
	const line = await back();
	await until(() => went(line).length > 0);
	settles(line);
	await moment();
	expect(went(line)).toEqual(['+1']);
	expect(waiting().map(({ id }) => id)).toEqual(theirs);
});
