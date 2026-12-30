import { afterEach, describe, expect, test } from 'bun:test';
import { get } from 'svelte/store';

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

/** What the sampler says about these connections. */
async function helped(...connections: Map<string, Report>[]): Promise<boolean | null | undefined> {
	const states = connections.map((report) => ({ pc: { connectionState: 'connected', getStats: async () => report, getSenders: () => [] } }));
	const sampled = new Promise<boolean | null | undefined>((resolve) => {
		callConnectionDiagnostics.subscribe((now) => { if (now.source === 'webrtc') resolve(now.throughHelper); });
	});
	startCallDiagnosticsPolling(() => states as never, () => {});
	return sampled;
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
