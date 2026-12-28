import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { awaitSteam } from './steamReturn';

const next = (channel: BroadcastChannel) => new Promise<unknown>((resolve) => { channel.onmessage = ({ data }) => resolve(data); });

test('only the window that started it takes the code, and says how it went', async () => {
	const taken: string[] = [];
	const stops = [awaitSteam('mine', async (code) => { taken.push(code); return true; }), awaitSteam('other', async (code) => { taken.push(`wrong ${code}`); return true; })];
	const page = new BroadcastChannel('wabi-steam');
	const heard = next(page);
	page.postMessage({ ticket: 'mine', receipt: 'code' });
	expect(await heard).toEqual({ ticket: 'mine', done: true });
	expect(taken).toEqual(['code']);
	for (const stop of stops) stop();
	page.close();
});

test('the page of the server calls on the same channel', () => {
	const server = readFileSync(new URL('../../../../core/crates/wabi-server/src/api/steam.rs', import.meta.url), 'utf8');
	expect(server).toContain("new BroadcastChannel('wabi-steam')");
	expect(server).toContain("wabi.postMessage({{ticket,receipt:'{receipt}'}})");
});
