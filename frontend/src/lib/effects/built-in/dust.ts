import type { AmbientEffect, EffectConfig } from '../types';

/** Dust — an old projector: specks and the odd scratch that hold for a frame or two, a few frames a second. */
export class DustEffect implements AmbientEffect {
	id = 'dust';
	name = 'Film dust';
	description = 'Specks and scratches of a worn film.';
	frameIntervalMs = 110;

	defaultConfig: EffectConfig = { color: '#f0e8d8', color2: '#0c0a08', intensity: 0.6, size: 1, speed: 1 };

	private ctx: CanvasRenderingContext2D | null = null;
	private W = 0;
	private H = 0;
	private scratch = { x: 0, left: 0 };

	init(canvas: HTMLCanvasElement, _config: EffectConfig): void {
		this.ctx = canvas.getContext('2d');
		if (!this.ctx) return;
		const dpr = Math.min(window.devicePixelRatio || 1, 2);
		canvas.width = window.innerWidth * dpr;
		canvas.height = window.innerHeight * dpr;
		this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		this.resize(window.innerWidth, window.innerHeight);
	}

	render(_deltaTime: number, config: EffectConfig): void {
		const ctx = this.ctx;
		if (!ctx) return;
		ctx.clearRect(0, 0, this.W, this.H);
		const strength = config.intensity ?? 0.6;
		const size = config.size ?? 1;
		const count = Math.round((this.W * this.H) / 60000 * (0.4 + strength));
		for (let i = 0; i < count; i++) {
			const r = (0.4 + Math.pow(Math.random(), 4) * 2.6) * size;
			ctx.globalAlpha = Math.random() * 0.42 * strength;
			ctx.fillStyle = Math.random() < 0.7 ? config.color : (config.color2 ?? '#0c0a08');
			ctx.beginPath();
			ctx.ellipse(Math.random() * this.W, Math.random() * this.H, r * (1 + Math.random() * 2), r, Math.random() * Math.PI, 0, Math.PI * 2);
			ctx.fill();
		}
		// A scratch stays in place for a moment and trembles; most of the time there is none.
		if (this.scratch.left > 0) this.scratch.left -= 1;
		else if (Math.random() < 0.05 * (config.speed ?? 1)) this.scratch = { x: Math.random() * this.W, left: 5 + Math.floor(Math.random() * 14) };
		if (this.scratch.left > 0) {
			ctx.globalAlpha = 0.2 * strength;
			ctx.fillStyle = config.color;
			ctx.fillRect(this.scratch.x + Math.random() * 2, 0, 1, this.H);
		}
		ctx.globalAlpha = 1;
	}

	resize(width: number, height: number): void {
		this.W = width;
		this.H = height;
	}

	destroy(): void {
		this.ctx?.clearRect(0, 0, this.W, this.H);
		this.ctx = null;
	}
}
