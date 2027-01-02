/** What a shader paints with when the post has no picture for it: drawn here, never fetched. */
import type { OwnPicture } from './plan';

const SIDE = 256;
let noise: ImageData | null = null;

/** Soft noise that goes on at its edges. Each colour has its own, and the first stands for all where only one is wanted. */
function softNoise(): ImageData {
	if (noise) return noise;
	const out = new ImageData(SIDE, SIDE);
	let seed = 20260102;
	const next = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
	for (let color = 0; color < 3; color++) {
		const sum = new Float32Array(SIDE * SIDE);
		for (let cells = 4, weight = 0.5; cells <= 64; cells *= 2, weight /= 2) {
			const grid = Float32Array.from({ length: cells * cells }, next), step = SIDE / cells;
			for (let y = 0; y < SIDE; y++) for (let x = 0; x < SIDE; x++) {
				const left = Math.floor(x / step), top = Math.floor(y / step), right = (left + 1) % cells, low = (top + 1) % cells;
				let u = x / step - left, v = y / step - top;
				u *= u * (3 - 2 * u); v *= v * (3 - 2 * v);
				const upper = grid[top * cells + left] * (1 - u) + grid[top * cells + right] * u;
				const lower = grid[low * cells + left] * (1 - u) + grid[low * cells + right] * u;
				sum[y * SIDE + x] += (upper * (1 - v) + lower * v) * weight;
			}
		}
		let least = Infinity, most = -Infinity;
		for (const one of sum) { least = Math.min(least, one); most = Math.max(most, one); }
		for (let at = 0; at < sum.length; at++) out.data[at * 4 + color] = ((sum[at] - least) / (most - least)) * 255;
	}
	for (let at = 3; at < out.data.length; at += 4) out.data[at] = 255;
	return (noise = out);
}

/** A little picture of a boat, for shaders that change one. Alone it has round corners with nothing around them; `whole` goes to its edges. */
function boat(whole = false): ImageData {
	const canvas = Object.assign(document.createElement('canvas'), { width: SIDE, height: SIDE }), pen = canvas.getContext('2d', { willReadFrequently: true })!;
	if (!whole) { pen.beginPath(); pen.roundRect(16, 16, 224, 224, 36); pen.clip(); }
	const sky = pen.createLinearGradient(0, 16, 0, 170);
	sky.addColorStop(0, '#2b4c6f'); sky.addColorStop(1, '#f0b67a');
	pen.fillStyle = sky; pen.fillRect(0, 0, SIDE, SIDE);
	pen.fillStyle = '#fff0c9'; pen.beginPath(); pen.arc(180, 96, 24, 0, 7); pen.fill();
	pen.fillStyle = '#23626f'; pen.fillRect(0, 168, SIDE, 88);
	pen.fillStyle = '#f8efe0'; pen.beginPath(); pen.moveTo(118, 58); pen.lineTo(118, 156); pen.lineTo(62, 156); pen.fill();
	pen.fillStyle = '#d8563f'; pen.beginPath(); pen.moveTo(126, 74); pen.lineTo(126, 156); pen.lineTo(172, 156); pen.fill();
	pen.fillStyle = '#4a2c22'; pen.beginPath(); pen.moveTo(52, 164); pen.lineTo(186, 164); pen.lineTo(164, 192); pen.lineTo(76, 192); pen.fill();
	pen.strokeStyle = '#8cc4c4'; pen.lineWidth = 4;
	for (const [x, y] of [[40, 206], [120, 218], [188, 204]]) { pen.beginPath(); pen.moveTo(x, y); pen.lineTo(x + 34, y); pen.stroke(); }
	return pen.getImageData(0, 0, SIDE, SIDE);
}

const plain = (...color: number[]) => new ImageData(new Uint8ClampedArray(color), 1, 1);

export function ownPicture(which: OwnPicture, gray: boolean): ImageData {
	if (which === 'noise') {
		if (!gray) return softNoise();
		const all = softNoise(), one = new ImageData(new Uint8ClampedArray(all.data), SIDE, SIDE);
		for (let at = 0; at < one.data.length; at += 4) one.data[at + 1] = one.data[at + 2] = one.data[at];
		return one;
	}
	if (which === 'sprite' || which === 'scene') return boat(which === 'scene');
	return which === 'white' ? plain(255, 255, 255, 255) : which === 'black' ? plain(0, 0, 0, 255) : which === 'clear' ? plain(0, 0, 0, 0) : plain(128, 128, 255, 255);
}
