import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { get } from 'svelte/store';
import { awayForUpdate, downtime, readDowntime, setDowntime } from './downtime';

const MINUTE = 60_000;
const NOON = Date.UTC(2026, 11, 29, 12, 0, 0);
/** Said at noon: down at 12:03, back by 12:05. */
const said = (now = NOON) => ({ startsAt: NOON + 3 * MINUTE, backBy: NOON + 5 * MINUTE, now });

afterEach(() => {
	setSystemTime();
	setDowntime(null);
});

describe('the time an update takes the server away', () => {
	test('a clock that is right shows the times the server named', () => {
		// Half a second on the way must not make it 12:05:00.5, nor a clock just behind 12:04.
		for (const late of [500, -20_000]) {
			expect(readDowntime(said(), NOON + late)).toEqual({ startsAt: NOON + 3 * MINUTE + late, backBy: NOON + 5 * MINUTE });
		}
	});

	test('a clock that is an hour ahead shows its own times', () => {
		const here = NOON + 60 * MINUTE;
		expect(readDowntime(said(), here)).toEqual({ startsAt: here + 3 * MINUTE, backBy: here + 5 * MINUTE });
	});

	test('nothing is said, or nothing that can be read', () => {
		for (const other of [null, undefined, {}, 'soon', { startsAt: 1, backBy: '2', now: 1 }, { startsAt: NaN, backBy: 5, now: 1 }]) {
			expect(readDowntime(other, NOON)).toBeNull();
		}
		expect(readDowntime(said(NOON + 5 * MINUTE), NOON + 5 * MINUTE)).toBeNull();
	});

	test('a server that does not answer is updating only between the two times', () => {
		setSystemTime(NOON);
		setDowntime(said());
		expect(awayForUpdate(NOON + 2 * MINUTE)).toBe(false);
		expect(awayForUpdate(NOON + 3 * MINUTE - 5_000)).toBe(true);
		expect(awayForUpdate(NOON + 5 * MINUTE - 1)).toBe(true);
		expect(awayForUpdate(NOON + 5 * MINUTE)).toBe(false);
	});

	test('it ends when the server is back and says nothing, or at the time it named', async () => {
		setDowntime({ startsAt: Date.now(), backBy: Date.now() + MINUTE, now: Date.now() });
		expect(get(downtime)).not.toBeNull();
		setDowntime(undefined);
		expect(get(downtime)).toBeNull();
		const now = Date.now();
		setDowntime({ startsAt: now, backBy: now + 40, now });
		expect(awayForUpdate()).toBe(true);
		await Bun.sleep(80);
		expect(get(downtime)).toBeNull();
	});
});

test('the app hears it when it connects, and forgets it with the server and the account', async () => {
	const source = await Bun.file(new URL('./socketConnectionCore.ts', import.meta.url)).text();
	expect(source).toContain('setDowntime(payload?.downtime);\n\t\t\t_restartHistoryRequests();');
	expect(source).toContain("on('server-downtime', (payload: { downtime?: unknown }) => setDowntime(payload?.downtime));");
	expect(source.match(/this\.clearAccountRoster\(\);\n\t+setDowntime\(null\);/g)).toHaveLength(2);
});
