// Pha Khao Ma, the checked cotton cloth used for everything from a sash to a hammock. One repeat, woven
// thread by thread in plain weave (over one, under one), with the small even checks that tell it from a
// tartan: red and indigo of nearly the same width, parted by thin white lines. Drawn at twice its size.
export const size = [168, 168];
const RED = [178, 30, 44], WHITE = [252, 245, 231], INDIGO = [30, 52, 104];
const THREADS = [[RED, 12], [WHITE, 3], [INDIGO, 10], [WHITE, 3]].flatMap(([color, count]) => Array(count).fill(color));
export function draw(ctx, W, H) {
	const px = ctx.createImageData(W, H), thread = W / THREADS.length;
	for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
		const i = Math.floor(x / thread), j = Math.floor(y / thread), warp = ((i + j) & 1) === 0;
		const across = ((warp ? x : y) % thread + 0.5) / thread;
		const round = 0.84 + 0.2 * Math.sin(across * Math.PI) + (((i * 7 + j * 13) % 5) - 2) * 0.015;
		const color = warp ? THREADS[i] : THREADS[j], at = (y * W + x) * 4;
		for (let c = 0; c < 3; c++) px.data[at + c] = Math.min(255, color[c] * round);
		px.data[at + 3] = 255;
	}
	ctx.putImageData(px, 0, 0);
}
