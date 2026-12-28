import { glow, rng } from './kit.js';

// Matrix: the rain, held still. Columns of mirrored signs, bright at the head and burnt in behind it.
export function draw(ctx, W, H) {
	const random = rng(101), signs = 'ｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎﾏﾐﾑﾒﾓﾔﾕﾖﾗﾘﾙﾚﾛﾜﾝ0123456789:.=*+<>'.split('');
	ctx.fillStyle = '#010502'; ctx.fillRect(0, 0, W, H); glow(ctx, W * 0.9, H * 0.5, 900, '0,90,34', 0.6); glow(ctx, 0, H * 0.7, 700, '0,80,30', 0.55);
	ctx.textAlign = 'center';
	for (const [size, alpha] of [[17, 0.36], [25, 1]]) {
		ctx.font = `600 ${size}px "Noto Sans Mono CJK JP", "Noto Sans CJK JP", monospace`;
		for (let x = size / 2; x < W; x += size) { if (random() < 0.24) continue; const head = Math.floor(random() * (H / size + 18)), tail = 9 + Math.floor(random() * 30); for (let k = 0; k < tail; k++) { const y = (head - k) * size; if (y < 0 || y > H + size) continue; const t = 1 - k / tail; ctx.save(); ctx.translate(x, y); ctx.scale(-1, 1); ctx.fillStyle = k === 0 ? `rgba(214,255,222,${alpha})` : `rgba(${Math.round(20 * t)},${Math.round(130 + 110 * t)},${Math.round(50 + 24 * t)},${alpha * (0.16 + t * t * 0.76)})`; if (k === 0) { ctx.shadowColor = '#4dff88'; ctx.shadowBlur = 14; } ctx.fillText(signs[Math.floor(random() * signs.length)], 0, 0); ctx.restore(); } }
	}
}
