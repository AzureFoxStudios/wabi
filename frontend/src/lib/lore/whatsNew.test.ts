import { describe, expect, test } from 'bun:test';
import { changeRows, filesByRevision, readSeen, writeSeen } from './whatsNew';

const minute = 60_000, start = new Date('2026-12-28T10:00:00').getTime();
const at = (hash: string, message: string, authorId: number, after: number) => ({ hash, message, authorId, timestamp: start + after * minute });

describe('what is new in a Lore project', () => {
	test('one publish is one row with all its files, each with the revision that holds it', () => {
		const rows = changeRows(
			[at('b', 'New helmet', 2, 1), at('a', 'New helmet', 2, 0), at('old', 'Start', 2, -500)],
			[{ path: 'helmet.glb', action: 'upload', revision: 'a' }, { path: 'helmet.png', action: 'upload', revision: 'b' }, { path: '*', action: 'snapshot', revision: 'old' }],
			null, 1
		);
		expect(rows.map((row) => [row.message, row.files.map((file) => [file.path, file.hash])])).toEqual([
			['New helmet', [['helmet.png', 'b'], ['helmet.glb', 'a']]],
			['Start', []]
		]);
	});

	test('new is what others did since the last look, also when the server sends seconds', () => {
		const revisions = [at('mine', 'Mine', 1, 9), at('theirs', 'Theirs', 2, 8), at('before', 'Before', 2, 1)].map((one) => ({ ...one, timestamp: one.timestamp / 1000 }));
		const fresh = (seen: number | null) => changeRows(revisions, [], seen, 1).filter((row) => row.fresh).map((row) => row.hash);
		expect(fresh(start + 5 * minute)).toEqual(['theirs']);
		expect(fresh(null)).toEqual([]);
	});

	test('a file listed twice for one revision counts once', () => {
		const entry = { path: 'a.txt', action: 'upload', revision: 'r' };
		expect(filesByRevision([entry, entry]).get('r')?.length).toBe(1);
	});

	test('the last look is kept for one account on one server', () => {
		const kept = new Map<string, string>();
		const store = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) };
		expect(readSeen('https://a.example', '1', 'ch_1', store)).toBeNull();
		writeSeen('https://a.example/', '1', 'ch_1', 5, store);
		expect(readSeen('https://a.example', '1', 'ch_1', store)).toBe(5);
		expect(readSeen('https://b.example', '1', 'ch_1', store)).toBeNull();
		expect(readSeen('https://a.example', '2', 'ch_1', store)).toBeNull();
	});
});
