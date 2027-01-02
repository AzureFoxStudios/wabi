import { afterEach, describe, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import type { CallConnectionDiagnostics } from './callingTypes';

(globalThis as any).window ??= { setInterval, clearInterval }; // the sampler runs only in a page
const { startCallDiagnosticsPolling, stopCallDiagnosticsPolling } = await import('./callingDiagnostics');
const { callConnectionDiagnostics } = await import('./callingStateStores');

afterEach(() => { stopCallDiagnosticsPolling(); });

type Report = { id: string; type: string; [key: string]: unknown };
const stats = (...reports: Report[]) => new Map(reports.map((report) => [report.id, report]));
/** Both ends, and a way through a relay that was tried as well and works too. */
const ends = (mine: string, theirs: string): Report[] => [
	{ id: 'mine', type: 'local-candidate', candidateType: mine },
	{ id: 'theirs', type: 'remote-candidate', candidateType: theirs },
	{ id: 'relay', type: 'local-candidate', candidateType: 'relay' }
];
const used = { id: 'used', type: 'candidate-pair', state: 'succeeded', nominated: true, localCandidateId: 'mine', remoteCandidateId: 'theirs' };
const spare = { id: 'spare', type: 'candidate-pair', state: 'succeeded', nominated: true, localCandidateId: 'relay', remoteCandidateId: 'theirs' };
/** Chromium names the pair in the report of the transport, Firefox marks the pair. */
const chromium = (mine: string, theirs: string) => stats({ id: 'transport', type: 'transport', selectedCandidatePairId: 'used' }, used, spare, ...ends(mine, theirs));
const firefox = (mine: string, theirs: string) => stats({ ...used, selected: true }, { ...spare, selected: false }, ...ends(mine, theirs));
const searching = stats({ id: 'transport', type: 'transport', iceState: 'checking' }, { ...used, state: 'in-progress', nominated: false }, ...ends('host', 'host'));

/** A connection to somebody, and what the browser says about it. */
const to = (targetId: string, getStats: () => Promise<Map<string, Report>>) => ({ targetId, pc: { connectionState: 'connected', getStats, getSenders: () => [], getTransceivers: () => [] } });
/** The next numbers that are shown. */
const shown = () => new Promise<CallConnectionDiagnostics>((resolve) => {
	let first = true;
	const stop = callConnectionDiagnostics.subscribe((now) => {
		if (!first && now.source === 'webrtc') { stop(); resolve(now); }
		first = false;
	});
});
/** What the sampler says about these connections. */
async function helped(...connections: Map<string, Report>[]): Promise<boolean | null | undefined> {
	const numbers = shown(), states = connections.map((report, i) => to(String(i), async () => report));
	startCallDiagnosticsPolling(() => states as never);
	return (await numbers).throughHelper;
}

describe('whether a call helper carries a direct connection', () => {
	for (const [name, browser] of Object.entries({ chromium, firefox })) {
		test(`${name}: a relay at either end counts, one that is not used does not`, async () => {
			expect(await helped(browser('host', 'srflx'))).toBe(false);
			stopCallDiagnosticsPolling();
			expect(await helped(browser('relay', 'srflx'))).toBe(true);
			stopCallDiagnosticsPolling();
			expect(await helped(browser('host', 'relay'))).toBe(true);
		});
	}

	test('nothing is said before a pair is chosen, and nothing is left when the call is over', async () => {
		expect(await helped(searching)).toBeNull();
		stopCallDiagnosticsPolling();
		expect(await helped(chromium('relay', 'host'))).toBe(true);
		stopCallDiagnosticsPolling();
		expect(get(callConnectionDiagnostics).throughHelper).toBeNull();
	});

	test('in a group one person behind the helper is enough, and one who is not known keeps it open', async () => {
		expect(await helped(chromium('host', 'host'), chromium('host', 'relay'))).toBe(true);
		stopCallDiagnosticsPolling();
		expect(await helped(chromium('host', 'host'), searching)).toBeNull();
		stopCallDiagnosticsPolling();
		expect(await helped(chromium('host', 'host'), chromium('srflx', 'host'))).toBe(false);
	});
});

describe('one connection that the browser says nothing about', () => {
	const nothing: Record<string, () => Promise<never>> = { 'it never answers': () => new Promise(() => {}), 'it refuses': async () => { throw new Error('The connection is broken'); } };
	for (const [how, getStats] of Object.entries(nothing)) test(`${how}: the line to everybody else is watched all the same, and the numbers are about them`, async () => {
		const looked: string[] = [], handlers = {
			screenOf: () => undefined, getsPictures: () => false, inTurn: (_state: unknown, work: () => Promise<void>) => work(), say: () => {},
			throughServer: ({ targetId }: { targetId: string }) => { looked.push(targetId); return null; }
		};
		const numbers = shown(), ben = chromium('host', 'host').set('out', { id: 'out', type: 'outbound-rtp', packetsSent: 7 });
		startCallDiagnosticsPolling(() => [to('ann', getStats), to('ben', async () => ben)] as never, handlers as never);
		expect(await numbers).toMatchObject({ packetsSent: 7, throughHelper: null }); // hers may go through a helper
		expect(looked).toEqual(['ben']);
	});

	test('the speed is never the difference between two connections', async () => {
		const sent = (bytesSent: number) => stats({ id: 'out', type: 'outbound-rtp', bytesSent });
		let quiet = false;
		const numbers = shown();
		startCallDiagnosticsPolling(() => [to('ann', () => quiet ? nothing['it never answers']() : Promise.resolve(sent(1_000))), to('ben', async () => sent(9_000_000))] as never);
		await numbers;
		quiet = true;
		expect((await shown()).outboundKbps).toBeNull();
	});
});
