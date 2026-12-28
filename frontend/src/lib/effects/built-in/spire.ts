import type { AmbientEffect, EffectConfig } from '../types';

interface Streak {
	radius: number;
	angle: number;
	length: number;
	width: number;
	alpha: number;
}

interface Star {
	x: number;
	y: number;
	size: number;
	phase: number;
}

/** Where the tip of the tower is in `styles/looks/art/spire.webp` (1920 × 1200, laid out as `cover`). */
const TIP = { x: 0.865, y: 0.2 };

/**
 * The Spire — the sky turning around the tip of the peak, from memory of the atmosphere in Slay the
 * Spire; no game assets. Behind the theme's own picture it only adds the turning stars. On its own it
 * brings a night sky and the ridge.
 */
export class SpireEffect implements AmbientEffect {
	id = 'spire';
	name = 'The Spire';
	paintsGround = true;
	description = 'The swirling star vortex around the Spire peak from Slay the Spire.';

	private ctx: CanvasRenderingContext2D | null = null;
	private streaks: Streak[] = [];
	private stars: Star[] = [];
	private time = 0;
	private W = 0;
	private H = 0;

	defaultConfig: EffectConfig = {
		color: '#8fb0ff',
		color2: '#dfe6ff',
		color3: '#0a0f1e',
		intensity: 1,
		size: 1,
		speed: 1,
	};

	init(canvas: HTMLCanvasElement, _config: EffectConfig): void {
		this.ctx = canvas.getContext('2d');
		this.time = 0;
		this.resize(window.innerWidth, window.innerHeight);
	}

	render(deltaTime: number, config: EffectConfig): void {
		const ctx = this.ctx;
		if (!ctx) return;
		const { W, H } = this;
		const speed = config.speed ?? 1;
		const dt = Math.min(deltaTime, 100) / 1000 * speed;
		const intensity = Math.min(1, Math.max(0, config.intensity ?? 1));
		const size = config.size ?? 1;
		this.time += dt;

		const fit = Math.max(W / 1920, H / 1200);
		const cx = config.scenery ? W / 2 + (TIP.x - 0.5) * 1920 * fit : W / 2;
		const cy = config.scenery ? H / 2 + (TIP.y - 0.5) * 1200 * fit : H * 0.22;

		if (config.scenery) {
			ctx.clearRect(0, 0, W, H);
		} else {
			ctx.fillStyle = config.color3 || this.defaultConfig.color3!;
			ctx.fillRect(0, 0, W, H);
		}

		// The sky ends where the mountains begin.
		const sky = (y: number) => Math.min(1, Math.max(0, (H * 0.72 - y) / (H * 0.16)));
		// The tower stands in front of it.
		const clear = (x: number, y: number) => !config.scenery || y < cy || Math.abs(x - cx) > (30 + 170 * ((y - cy) / (H - cy)) ** 0.8) * fit;

		ctx.fillStyle = config.color2 || this.defaultConfig.color2!;
		for (const star of this.stars) {
			const x = star.x * W, y = star.y * H;
			if (!clear(x, y)) continue;
			ctx.globalAlpha = intensity * sky(y) * (0.12 + 0.5 * (0.5 + 0.5 * Math.sin(this.time * 1.5 + star.phase)));
			ctx.beginPath();
			ctx.arc(x, y, star.size * size, 0, Math.PI * 2);
			ctx.fill();
		}

		ctx.strokeStyle = config.color || this.defaultConfig.color;
		ctx.lineCap = 'round';
		for (const streak of this.streaks) {
			streak.angle += (dt * 26) / (streak.radius * 0.6 + 60);
			const at = (part: number): [number, number] => [cx + Math.cos(streak.angle + streak.length * part) * streak.radius, cy + Math.sin(streak.angle + streak.length * part) * streak.radius * 0.87];
			const [x, y] = at(0.5);
			if (x < -200 || x > W + 200 || y < -200) continue;
			if (![0, 0.25, 0.5, 0.75, 1].every((part) => clear(...at(part)))) continue;
			const alpha = intensity * Math.min(sky(at(0)[1]), sky(y), sky(at(1)[1])) * streak.alpha;
			if (alpha < 0.01) continue;
			ctx.lineWidth = streak.width * size;
			// Two strokes, the second only at the front: a tail without a gradient for every line.
			for (const [from, part] of [[0, 0.45], [streak.length * 0.55, 1]]) {
				ctx.globalAlpha = alpha * part;
				ctx.beginPath();
				ctx.ellipse(cx, cy, streak.radius, streak.radius * 0.87, 0, streak.angle + from, streak.angle + streak.length);
				ctx.stroke();
			}
		}
		ctx.globalAlpha = 1;
		if (!config.scenery) this.drawRidge(ctx, config.color3 || this.defaultConfig.color3!);
	}

	private drawRidge(ctx: CanvasRenderingContext2D, color: string): void {
		const { W, H } = this;
		const foot = H * 0.8;
		ctx.fillStyle = color;
		ctx.beginPath();
		for (const [at, half, height] of [[0.18, 0.42, 0.3], [0, 0.3, 0.58], [-0.22, 0.46, 0.34], [-0.62, 0.55, 0.18]]) {
			ctx.moveTo(W / 2 + (at - half) * H, foot);
			ctx.lineTo(W / 2 + at * H, foot - height * H);
			ctx.lineTo(W / 2 + (at + half) * H, foot);
		}
		ctx.rect(0, foot, W, H - foot);
		ctx.fill();
		ctx.globalAlpha = 0.45;
		ctx.fillStyle = 'black';
		ctx.fill();
		ctx.globalAlpha = 1;
	}

	resize(width: number, height: number): void {
		this.W = width;
		this.H = height;
		const far = Math.hypot(width, height);
		this.streaks = Array.from({ length: 74 }, () => {
			const out = Math.random();
			const radius = 70 + out * far * 0.85;
			return {
				radius,
				angle: Math.random() * Math.PI * 2,
				length: Math.min(1.5, (90 + Math.random() * 190) / radius),
				width: 0.8 + Math.random() * 1.6,
				alpha: 0.14 + Math.random() * 0.4 * (1 - out * 0.5),
			};
		});
		this.stars = Array.from({ length: Math.min(120, Math.round((width * height) / 15000)) }, () => ({
			x: Math.random(),
			y: Math.random() * 0.74,
			size: 0.6 + Math.random() * 1.1,
			phase: Math.random() * 40,
		}));
	}

	destroy(): void {
		this.ctx?.clearRect(0, 0, this.W, this.H);
		this.ctx = null;
		this.streaks = [];
		this.stars = [];
	}
}
