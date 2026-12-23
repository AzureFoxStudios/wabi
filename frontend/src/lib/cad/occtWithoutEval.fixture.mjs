// Run by embindWithoutEval.test.ts in Node with --disallow-code-generation-from-strings,
// which refuses what a page without 'unsafe-eval' refuses. Prints what each file holds.
import { readFileSync } from 'node:fs';
const [shim, ...files] = process.argv.slice(2);
if (shim !== 'none') (await import(shim)).forbidTextAsCode(globalThis);
const library = new URL('../../../node_modules/@sunbox/occt-import-js/', import.meta.url);
const { default: factory } = await import(new URL('dist/occt-import-js.js', library));
const occt = await factory({ wasmBinary: readFileSync(new URL('dist/occt-import-js.wasm', library)) });
const out = [];
for (const file of files) {
	const bytes = new Uint8Array(readFileSync(new URL(file, library)));
	const read = /\.ig(e)?s$/i.test(file) ? 'ReadIgesFile' : 'ReadStepFile';
	// More than once: what is not cleaned up after a call shows as a crash or as growing memory.
	let result;
	for (let turn = 0; turn < 3; turn += 1) result = occt[read](bytes, null);
	out.push({ success: result.success, meshes: result.meshes?.length ?? 0, triangles: (result.meshes ?? []).reduce((sum, mesh) => sum + mesh.index.array.length / 3, 0), root: result.root?.children?.length ?? 0 });
}
out.push({ params: occt.ReadStepFile(new Uint8Array(readFileSync(new URL(files[0], library))), { linearUnit: 'inch' }).meshes[0].attributes.position.array.map(Math.abs).sort((a, b) => b - a)[0] });
out.push({ broken: occt.ReadStepFile(new TextEncoder().encode('not a drawing'), null).success });
console.log(JSON.stringify(out));
