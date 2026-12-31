import { expect, test } from 'bun:test';
import type { Meeting } from '../meetings/meeting';
import type { ProjectCard } from '../projectCards';
import type { NewsPage, NewsPicture, NewsPost } from './news';
import { placeEntries, splitAtDay, type StreamEntry } from './place';

/** Noon, so that seconds and minutes stay on one day anywhere. */
const NOON = new Date(2027, 0, 15, 12).getTime();
const at = (seconds: number) => NOON + seconds * 1000;
const micros = (seconds: number) => at(seconds) * 1000;
const card = (taskId: string, seconds: number) => ({ taskId, createdAtMicros: micros(seconds) }) as ProjectCard;
const post = (threadId: string, seconds: number, more = {}) => ({ threadId, createdAtMicros: micros(seconds), editedAtMicros: null, lastReplyAtMicros: null, ...more }) as NewsPost;
const page = (pageId: string, seconds: number, edited: number | null = null) => ({ pageId, createdAtMicros: micros(seconds), editedAtMicros: edited === null ? null : micros(edited) }) as NewsPage;
/** As the server sends them: the newest first. */
const pictures = (...seconds: number[]) => seconds.map((second, index) => ({ id: `${index}`, createdAtMicros: micros(second) }) as NewsPicture).reverse();
const news = (more = {}) => ({ posts: [], pages: [], pictures: [], ...more });
const short = (slots: StreamEntry[][]) => slots.map((slot) => slot.map((entry) =>
	entry.kind === 'cards' ? entry.cards.map((one) => one.taskId).join('') : entry.kind === 'pictures' ? `${entry.pictures.length} pictures` : entry.key).join(' '));

test('cards, posts, pages and pictures stand in the order they happened', () => {
	const all = news({ posts: [post('t', 20)], pages: [page('p', 5)], pictures: pictures(100, 200) });
	expect(short(placeEntries([card('a', 1), card('b', 2), card('c', 30)], all, [at(10), at(150)]))).toEqual(['ab page:p', 'post:t c 1 pictures', '1 pictures']);
	expect(short(placeEntries([card('a', 1), card('b', 2)], news({ posts: [post('t', 1.5)] }), []))).toEqual(['a post:t b']);
	expect(placeEntries([], news(), [at(1)])).toEqual([[], []]);
});

test('an answer or an edit moves a post or a page to where it happened', () => {
	const times = [at(10), at(20)];
	expect(short(placeEntries([], news({ posts: [post('t', 1)], pages: [page('p', 1)] }), times))).toEqual(['post:t page:p', '', '']);
	expect(short(placeEntries([], news({ posts: [post('t', 1, { lastReplyAtMicros: micros(15), editedAtMicros: micros(12) })], pages: [page('p', 1, 25)] }), times))).toEqual(['', 'post:t', 'page:p']);
});

test('a burst of pictures stays one row while others write in between', () => {
	expect(short(placeEntries([], news({ pictures: pictures(0, 2, 6, 14, 15) }), [at(1), at(3), at(12), at(30)]))).toEqual(['5 pictures', '', '', '', '']);
	// Too much was written in between, or too much time went by: the next one begins a new row.
	expect(short(placeEntries([], news({ pictures: pictures(0, 9) }), [at(1), at(2), at(3), at(4)]))).toEqual(['1 pictures', '', '', '', '1 pictures']);
	expect(short(placeEntries([], news({ pictures: pictures(0, 11) }), [at(5)]))).toEqual(['1 pictures', '1 pictures']);
	// Nobody wrote anything: hours apart they still lie together, as cards do.
	expect(short(placeEntries([], news({ pictures: pictures(0, 5000) }), []))).toEqual(['2 pictures']);
	const [slot] = placeEntries([], news({ pictures: pictures(0, 0, 0) }), []);
	expect(slot[0]).toMatchObject({ key: 'pictures:0', at: at(0), pictures: [{ id: '0' }, { id: '1' }, { id: '2' }] });
});

test('messages that are not loaded hide what happened around them', () => {
	const all = news({ posts: [post('old', 1), post('here', 15), post('late', 30)] });
	expect(short(placeEntries([], all, [at(10), at(20)], true, true))).toEqual(['', 'post:here', '']);
});

test('a new day begins a new row, under its own rule', () => {
	const DAY = 86_400;
	const [slot] = placeEntries([card('a', 0), card('b', DAY)], news({ pictures: pictures(1, DAY + 1) }), [at(DAY + 60)]);
	expect(short([slot])).toEqual(['a 1 pictures b 1 pictures']);
	const split = splitAtDay(slot, '2027-01-16');
	expect(short([split.above, split.under])).toEqual(['a 1 pictures', 'b 1 pictures']);
	expect(splitAtDay(slot, undefined)).toEqual({ above: slot, under: [] });
	expect(splitAtDay(slot, '2027-01-20')).toEqual({ above: slot, under: [] });
});

test('a meeting stands where it was made, in a room without any project too', () => {
	const meeting = (meetingId: string, seconds: number) => ({ meetingId, createdAtMicros: micros(seconds) }) as Meeting;
	expect(short(placeEntries([], news(), [at(10), at(20)], false, false, [meeting('a', 15), meeting('b', 40)]))).toEqual(['', 'meeting:a', 'meeting:b']);
	// Made before the oldest message that is loaded: it shows once somebody reads back that far.
	expect(short(placeEntries([], news(), [at(10)], true, false, [meeting('a', 5)]))).toEqual(['', '']);
});
