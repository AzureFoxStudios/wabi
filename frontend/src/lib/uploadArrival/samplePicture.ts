/** The picture in the settings preview, drawn here: a lake at dusk, with a paper boat. */
import type { Pixels } from './paint';
import { hash } from './fields';

export function samplePicture(width: number, height: number): Pixels | null {
	const canvas = document.createElement('canvas');
	canvas.width = width;
	canvas.height = height;
	const paper = canvas.getContext('2d', { willReadFrequently: true });
	if (!paper) return null;
	// Everything below is meant for a sheet of 160 by 100.
	paper.scale(width / 160, height / 100);
	const fill = (color: string | CanvasGradient, draw: () => void) => { paper.fillStyle = color; paper.beginPath(); draw(); paper.fill(); };
	const down = (from: number, to: number, ...colors: string[]) => {
		const shade = paper.createLinearGradient(0, from, 0, to);
		colors.forEach((color, i) => shade.addColorStop(i / (colors.length - 1), color));
		return shade;
	};
	fill(down(0, 60, '#23416e', '#6f6fa0', '#e79a83', '#f8cf94'), () => paper.rect(0, 0, 160, 60));
	const glow = paper.createRadialGradient(112, 46, 2, 112, 46, 44);
	glow.addColorStop(0, 'rgba(255, 226, 160, 0.9)');
	glow.addColorStop(1, 'rgba(255, 190, 130, 0)');
	fill(glow, () => paper.rect(0, 0, 160, 60));
	fill('#fff0c4', () => paper.arc(112, 45, 7.5, 0, Math.PI * 2));
	for (const [y, x, long] of [[17, 22, 40], [22, 34, 30], [12, 92, 34], [29, 118, 40], [33, 8, 26]]) fill('rgba(255, 214, 190, 0.42)', () => paper.ellipse(x + long / 2, y, long / 2, 1.5, 0, 0, Math.PI * 2));

	const ridge = (color: string | CanvasGradient, base: number, points: [number, number][]) => fill(color, () => {
		paper.moveTo(0, base);
		points.forEach(([x, y], i) => { const next = points[i + 1]; if (next) paper.quadraticCurveTo(x, y, (x + next[0]) / 2, (y + next[1]) / 2); else paper.lineTo(x, y); });
		paper.lineTo(160, base);
	});
	ridge(down(30, 60, '#7d6f9c', '#c98a92'), 60, [[0, 44], [22, 34], [44, 47], [66, 37], [92, 50], [126, 40], [160, 46]]);
	ridge(down(38, 60, '#3d5577', '#6a6b8c'), 60, [[0, 52], [18, 43], [36, 54], [58, 48], [80, 57], [112, 55], [138, 47], [160, 53]]);
	ridge('#1f3f4a', 60, [[0, 49], [10, 51], [26, 58], [44, 59.5], [160, 60]]);

	fill(down(60, 100, '#e8a58a', '#7d7ba0', '#24456a', '#16304c'), () => paper.rect(0, 60, 160, 40));
	for (let i = 0; i < 46; i++) {
		const y = 61.5 + Math.pow(hash(i, 1), 1.4) * 37, long = 3 + (y - 60) * 0.42 * (0.5 + hash(i, 2));
		const lit = Math.abs(hash(i, 3) - 0.5) < 0.24;
		const x = lit ? 112 + (hash(i, 4) - 0.5) * (6 + (y - 60) * 0.7) : hash(i, 5) * 160;
		fill(lit ? 'rgba(255, 224, 160, 0.72)' : i % 2 ? 'rgba(28, 58, 92, 0.5)' : 'rgba(240, 190, 180, 0.35)', () => paper.ellipse(x, y, long, 0.35 + (y - 60) * 0.02, 0, 0, Math.PI * 2));
	}

	// The boat: hull, two sails, and what the water keeps of them.
	const shape = (color: string, ...points: [number, number][]) => fill(color, () => points.forEach(([x, y], i) => (i ? paper.lineTo(x, y) : paper.moveTo(x, y))));
	shape('rgba(150, 45, 40, 0.55)', [38, 80], [66, 80], [60, 88], [45, 88]);
	shape('#d8452f', [35, 72], [70, 72], [62, 80.5], [42, 80.5]);
	shape('#a92f24', [52, 72], [70, 72], [62, 80.5], [52, 80.5]);
	shape('#fff4df', [51, 48], [51, 71], [36.5, 71]);
	shape('#e9cfa8', [53, 51], [53, 71], [66, 71]);

	// Reeds in front.
	paper.lineCap = 'round';
	for (let i = 0; i < 22; i++) {
		const x = 126 + hash(i, 6) * 36, high = 14 + hash(i, 7) * 24, lean = (hash(i, 8) - 0.35) * 12;
		paper.strokeStyle = ['#0f2a2c', '#1d4a3c', '#3f7a4a'][i % 3];
		paper.lineWidth = 0.9;
		paper.beginPath();
		paper.moveTo(x, 101);
		paper.quadraticCurveTo(x, 100 - high * 0.6, x + lean, 100 - high);
		paper.stroke();
		if (i % 3 === 0) fill('#8a4f2c', () => paper.ellipse(x + lean, 99 - high, 1, 3.4, lean * 0.03, 0, Math.PI * 2));
	}
	const pixels = paper.getImageData(0, 0, width, height);
	for (let i = 0; i < pixels.data.length; i += 4) {
		const grain = (hash(i, 9) - 0.5) * 9;
		for (let c = 0; c < 3; c++) pixels.data[i + c] += grain;
	}
	canvas.width = 0;
	return pixels;
}
