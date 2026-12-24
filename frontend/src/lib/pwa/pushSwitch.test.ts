import { expect, test } from 'bun:test';
import { backgroundPushView, readPushDeviceAnswer } from './pushSwitch';

test('only a complete answer counts as an answer', () => {
	expect(readPushDeviceAnswer(200, { registered: true, eligible: true })).toEqual({ server: 'registered', eligible: true });
	expect(readPushDeviceAnswer(200, { registered: false, eligible: true })).toEqual({ server: 'not-registered', eligible: true });
	expect(readPushDeviceAnswer(200, { registered: false, eligible: false })).toEqual({ server: 'not-registered', eligible: false });
	for (const [status, body] of [[401, {}], [403, { error: 'banned' }], [500, {}], [503, null], [200, {}], [200, null], [200, '<html>'], [200, { registered: 'true', eligible: true }]] as const) {
		expect(readPushDeviceAnswer(status, body)).toEqual({ server: 'unknown', eligible: null });
	}
});

test('a server from before this question is told apart from one that refuses', () => {
	for (const status of [404, 405]) expect(readPushDeviceAnswer(status, null)).toEqual({ server: 'older-server', eligible: null });
});

test('the switch reads on only when the device really gets alerts', () => {
	const view = (browserSubscribed: boolean, server: 'registered' | 'not-registered' | 'older-server' | 'unknown', eligible: boolean | null) =>
		backgroundPushView({ browserSubscribed, server, eligible });
	expect(view(true, 'registered', true)).toEqual({ on: true, serverDropped: false, unchecked: false });
	expect(view(true, 'not-registered', true)).toEqual({ on: false, serverDropped: true, unchecked: false });
	// A guest never gets push; there is nothing they could switch on.
	expect(view(true, 'not-registered', false)).toEqual({ on: false, serverDropped: false, unchecked: false });
	// An older server keeps the old meaning, so nothing goes falsely off.
	expect(view(true, 'older-server', null)).toEqual({ on: true, serverDropped: false, unchecked: false });
	// Refused (a banned person) or unreachable: never "on".
	expect(view(true, 'unknown', null)).toEqual({ on: false, serverDropped: false, unchecked: true });
	for (const server of ['registered', 'not-registered', 'older-server', 'unknown'] as const) {
		expect(view(false, server, true)).toEqual({ on: false, serverDropped: false, unchecked: false });
	}
});
