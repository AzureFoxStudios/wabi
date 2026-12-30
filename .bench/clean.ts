import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { takePlaceOut } from '../frontend/src/lib/privacy/placeInFile';
const from = new URL('../frontend/test/fixtures/place/', import.meta.url).pathname, to = new URL('../frontend/test-results/place/', import.meta.url).pathname;
mkdirSync(to, { recursive: true });
for (const name of readdirSync(from).filter((n) => !n.endsWith('.py'))) {
	const { blob } = await takePlaceOut(new Blob([readFileSync(from + name)]));
	writeFileSync(to + name, new Uint8Array(await blob!.arrayBuffer()));
}
const big = new Uint8Array(20 * 1024 * 1024); for (let at = 0; at < big.length; at += 65536) crypto.getRandomValues(big.subarray(at, at + 65536));
for (let at = 0; at < big.length; at++) if (big[at] === 255) big[at] = 254;
const jpg = readFileSync(from + 'photo.jpg');
const t = performance.now(); await takePlaceOut(new Blob([jpg, big])); console.log('20 MB photo', Math.round(performance.now() - t), 'ms');
