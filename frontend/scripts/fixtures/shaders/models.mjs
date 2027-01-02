/** Two models of our own, worked out here: a ring as .glb and a vase as .obj. */

/** Rows of corners around an axis, and the triangles between them. */
function turned(around, rows, corner) {
	const position = [], uv = [], index = [];
	for (let y = 0; y <= rows; y++) for (let x = 0; x <= around; x++) {
		position.push(...corner((x / around) * 2 * Math.PI, y / rows));
		uv.push(x / around, y / rows);
		if (x < around && y < rows) { const a = y * (around + 1) + x, c = a + around + 1; index.push(a, c, a + 1, a + 1, c, c + 1); }
	}
	return { position, uv, index };
}

/** A ring, 1.3 across. It brings no directions of its own, so those are worked out as well. */
export function ringGlb() {
	const { position, uv, index } = turned(96, 48, (around, v) => { const tube = v * 2 * Math.PI, far = 0.45 + 0.2 * Math.sin(tube); return [Math.sin(around) * far, 0.2 * Math.cos(tube), Math.cos(around) * far]; });
	const bin = Buffer.concat([Buffer.from(Float32Array.from(position).buffer), Buffer.from(Float32Array.from(uv).buffer), Buffer.from(Uint32Array.from(index).buffer)]);
	const count = position.length / 3, axis = (n) => position.filter((_one, at) => at % 3 === n), ends = (pick) => [0, 1, 2].map((n) => pick(...axis(n)));
	const json = {
		asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
		meshes: [{ primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1 }, indices: 2 }] }],
		accessors: [{ bufferView: 0, componentType: 5126, count, type: 'VEC3', min: ends(Math.min), max: ends(Math.max) }, { bufferView: 1, componentType: 5126, count, type: 'VEC2' }, { bufferView: 2, componentType: 5125, count: index.length, type: 'SCALAR' }],
		bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: count * 12 }, { buffer: 0, byteOffset: count * 12, byteLength: count * 8 }, { buffer: 0, byteOffset: count * 20, byteLength: index.length * 4 }],
		buffers: [{ byteLength: bin.length }]
	};
	let text = JSON.stringify(json);
	text += ' '.repeat((4 - (text.length % 4)) % 4);
	const head = Buffer.alloc(20), between = Buffer.alloc(8);
	head.write('glTF', 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(28 + text.length + bin.length, 8); head.writeUInt32LE(text.length, 12); head.write('JSON', 16);
	between.writeUInt32LE(bin.length, 0); between.write('BIN\0', 4);
	return Buffer.concat([head, Buffer.from(text), between, bin]);
}

/** A vase, 1.2 high, whose picture begins at the bottom, as in every .obj. */
export function vaseObj() {
	const { position, uv, index } = turned(64, 40, (around, v) => { const far = 0.28 + 0.14 * Math.sin(v * 5.2 - 0.6) * (1 - v * 0.2); return [Math.sin(around) * far, 0.6 - v * 1.2, Math.cos(around) * far]; });
	const lines = [];
	for (let n = 0; n < position.length; n += 3) lines.push(`v ${position.slice(n, n + 3).map((one) => one.toFixed(5)).join(' ')}`);
	for (let n = 0; n < uv.length; n += 2) lines.push(`vt ${uv[n].toFixed(5)} ${(1 - uv[n + 1]).toFixed(5)}`);
	for (let n = 0; n < index.length; n += 3) lines.push(`f ${index.slice(n, n + 3).map((one) => `${one + 1}/${one + 1}`).join(' ')}`);
	return Buffer.from(`${lines.join('\n')}\n`);
}
