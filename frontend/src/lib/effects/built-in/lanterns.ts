import type { AmbientEffect, EffectConfig } from '../types';

interface Lantern {
	x: number;
	y: number;
	size: number;
	rise: number;
	sway: number;
	flicker: number;
}

/** Lanterns — paper lanterns let go into the night, small ones further away and slower. Painted once each. */
export class LanternsEffect implements AmbientEffect {
	id = 'lanterns';
	name = 'Lanterns';
	description = 'Paper lanterns rising slowly into the night.';
	frameIntervalMs = 50;

	defaultConfig: EffectConfig = { color: '#ffbf57', color2: '#fff3bf', color3: '#d9602b', intensity: 0.85, size: 1, speed: 1 };

	private ctx: CanvasRenderingContext2D | null = null;
	private lanterns: Lantern[] = [];
	private sprite: HTMLCanvasElement | null = null;
	private spriteKey = '';
	private W = 0;
	private H = 0;

	init(canvas: HTMLCanvasElement, config: EffectConfig): void {
		this.ctx = canvas.getContext('2d');
		if (!this.ctx) return;
		const dpr = Math.min(window.devicePixelRatio || 1, 2);
		canvas.width = window.innerWidth * dpr;
		canvas.height = window.innerHeight * dpr;
		this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		this.resize(window.innerWidth, window.innerHeight);
		this.paintSprite(config);
	}

	private make(anywhere: boolean): Lantern {
		const size = 6 + Math.pow(Math.random(), 1.8) * 22;
		return {
			x: Math.random() * this.W,
			// They are let go from the bank, about two thirds of the way down, and thin out up there.
			y: anywhere ? Math.random() * this.H * 0.7 : this.H * (0.66 + Math.random() * 0.12),
			size,
			rise: 3 + size * 0.42,
			sway: Math.random() * Math.PI * 2,
			flicker: Math.random() * Math.PI * 2
		};
	}

	private paintSprite(config: EffectConfig): void {
		const [paper, flame, base] = [config.color, config.color2 ?? '#fff3bf', config.color3 ?? '#d9602b'];
		const key = `${paper}|${flame}|${base}`;
		if (key === this.spriteKey && this.sprite) return;
		const side = 200, c = side / 2, s = 26;
		const sprite = Object.assign(document.createElement('canvas'), { width: side, height: side });
		const ctx = sprite.getContext('2d');
		if (!ctx) return;
		const halo = ctx.createRadialGradient(c, c + s * 0.3, 0, c, c, c);
		halo.addColorStop(0, paper);
		halo.addColorStop(1, 'transparent');
		ctx.globalAlpha = 0.32;
		ctx.fillStyle = halo;
		ctx.fillRect(0, 0, side, side);
		ctx.globalAlpha = 1;
		const body = ctx.createRadialGradient(c, c + s * 0.6, 0, c, c, s * 1.4);
		body.addColorStop(0, flame);
		body.addColorStop(0.42, paper);
		body.addColorStop(1, base);
		ctx.fillStyle = body;
		ctx.beginPath();
		ctx.moveTo(c - s * 0.46, c + s);
		ctx.bezierCurveTo(c - s * 0.95, c - s * 0.1, c - s * 0.8, c - s, c, c - s);
		ctx.bezierCurveTo(c + s * 0.8, c - s, c + s * 0.95, c - s * 0.1, c + s * 0.46, c + s);
		ctx.closePath();
		ctx.fill();
		this.sprite = sprite;
		this.spriteKey = key;
	}

	render(deltaTime: number, config: EffectConfig): void {
		const ctx = this.ctx;
		if (!ctx) return;
		this.paintSprite(config);
		if (!this.sprite) return;
		ctx.clearRect(0, 0, this.W, this.H);
		const dt = Math.min(deltaTime, 120) / 1000 * (config.speed ?? 1);
		for (const lantern of this.lanterns) {
			lantern.y -= lantern.rise * dt;
			lantern.sway += 0.35 * dt;
			lantern.flicker += 5 * dt;
			if (lantern.y < -lantern.size * 3) Object.assign(lantern, this.make(false));
			// Fade in where they are let go and out near the top, with a small unsteady flame.
			const released = Math.min(1, Math.max(0, (this.H * 0.8 - lantern.y) / (this.H * 0.12)));
			const flame = 0.88 + Math.sin(lantern.flicker) * 0.06 + Math.sin(lantern.flicker * 2.7) * 0.05;
			ctx.globalAlpha = Math.min(1, released * flame * (0.3 + config.intensity * 0.7));
			const side = lantern.size * (config.size ?? 1) * 7.7;
			ctx.drawImage(this.sprite, lantern.x + Math.sin(lantern.sway) * lantern.size * 0.7 - side / 2, lantern.y - side / 2, side, side);
		}
		ctx.globalAlpha = 1;
	}

	resize(width: number, height: number): void {
		this.W = width;
		this.H = height;
		this.lanterns = Array.from({ length: Math.min(22, Math.round((width * height) / 75000)) }, () => this.make(true));
	}

	destroy(): void {
		this.ctx?.clearRect(0, 0, this.W, this.H);
		this.ctx = null;
		this.lanterns = [];
		this.sprite = null;
		this.spriteKey = '';
	}
}
