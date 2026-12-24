import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { functionFromKnownText } from './embindWithoutEval';

const HERE = new URL('./', import.meta.url).pathname;
const FILES = ['cube-10x10mm/Cube%2010x10.stp', 'cube-10x10mm/Cube%2010x10.igs', 'cax-if/as1_pe_203.stp'].map((name) => `test/testfiles/${name}`);

/** Reads real drawings in Node, which refuses to turn text into code when `forbidden`. */
async function read(shim: string, forbidden: boolean) {
	const node = Bun.spawn(['node', ...(forbidden ? ['--disallow-code-generation-from-strings'] : []), `${HERE}occtWithoutEval.fixture.mjs`, shim, ...FILES], { stdout: 'pipe', stderr: 'pipe' });
	const [out, code] = [await new Response(node.stdout).text(), await node.exited];
	return code === 0 ? JSON.parse(out.trim().split('\n').at(-1)!) : null;
}

test('STEP and IGES open where no text may become code, with the same result', async () => {
	const folder = mkdtempSync(join(tmpdir(), 'wabi-embind-'));
	try {
		const built = await Bun.build({ entrypoints: [`${HERE}embindWithoutEval.ts`], outdir: folder, naming: 'shim.mjs' });
		expect(built.success).toBe(true);
		const [plain, refused, ours] = await Promise.all([read('none', false), read('none', true), read(join(folder, 'shim.mjs'), true)]);
		expect(plain.slice(0, 3).map((file: { triangles: number }) => file.triangles)).toEqual([12, 12, 3848]);
		// If this ever works by itself, the stand-in can go.
		expect(refused).toBeNull();
		expect(ours).toEqual(plain);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}, 30_000);

test('a text it does not know is refused, never run', () => {
	expect(() => functionFromKnownText('return 1')).toThrow(EvalError);
	expect(() => functionFromKnownText('retType', 'return globalThis')).toThrow(EvalError);
	expect(() => functionFromKnownText()).toThrow(EvalError);
});
