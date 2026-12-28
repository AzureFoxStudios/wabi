import type { AmbientEffect, EffectConfig } from '../types';

interface Bubble {
	x: number;
	y: number;
	r: number;
	rise: number;
	sway: number;
	swaySpeed: number;
	wide: number;
}

/** Bubbles — glass bubbles that rise, sway and thin out near the top. Each size is painted once. */
export class BubblesEffect implements AmbientEffect {
	id = 'bubbles';
	name = 'Bubbles';
	description = 'Glass bubbles rising through clear air.';

	defaultConfig: EffectConfig = { color: '#ffffff', color2: '#8fdcff', color3: '#b8f26a', intensity: 0.8, size: 1, speed: 1 };

	private ctx: CanvasRenderingContext2D | null = null;
	private bubbles: Bubble[] = [];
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

	private make(anywhere: boolean): Bubble {
		const r = 5 + Math.pow(Math.random(), 2.4) * 34;
		return {
			x: Math.random() * this.W,
			y: anywhere ? Math.random() * this.H : this.H + r * 2,
			r,
			rise: 12 + r * 0.7 + Math.random() * 10,
			sway: Math.random() * Math.PI * 2,
			swaySpeed: 0.4 + Math.random() * 0.7,
			wide: 4 + Math.random() * 12
		};
	}

	private paintSprite(config: EffectConfig): void {
		const [light, sky, grass] = [config.color, config.color2 ?? '#8fdcff', config.color3 ?? '#b8f26a'];
		const key = `${light}|${sky}|${grass}`;
		if (key === this.spriteKey && this.sprite) return;
		const size = 160, r = 76, c = size / 2;
		const sprite = Object.assign(document.createElement('canvas'), { width: size, height: size });
		const ctx = sprite.getContext('2d');
		if (!ctx) return;
		const disc = (fill: string | CanvasGradient, alpha: number) => {
			ctx.globalAlpha = alpha;
			ctx.fillStyle = fill;
			ctx.beginPath();
			ctx.arc(c, c, r, 0, Math.PI * 2);
			ctx.fill();
		};
		const rim = ctx.createRadialGradient(c, c, r * 0.66, c, c, r);
		rim.addColorStop(0, 'transparent');
		rim.addColorStop(0.8, sky);
		rim.addColorStop(1, light);
		disc(rim, 0.75);
		const lit = ctx.createRadialGradient(c + r * 0.34, c + r * 0.5, 0, c + r * 0.34, c + r * 0.5, r * 0.55);
		lit.addColorStop(0, grass);
		lit.addColorStop(1, 'transparent');
		disc(lit, 0.5);
		ctx.globalAlpha = 0.9;
		ctx.fillStyle = light;
		ctx.beginPath();
		ctx.ellipse(c - r * 0.36, c - r * 0.48, r * 0.3, r * 0.15, -0.7, 0, Math.PI * 2);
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
		const dt = Math.min(deltaTime, 100) / 1000 * (config.speed ?? 1);
		for (const b of this.bubbles) {
			b.y -= b.rise * dt;
			b.sway += b.swaySpeed * dt;
			if (b.y < -b.r * 2) Object.assign(b, this.make(false));
			const r = b.r * (config.size ?? 1);
			// The last fifth of the way up they thin out rather than hitting the edge.
			ctx.globalAlpha = Math.min(1, Math.max(0, b.y / (this.H * 0.2))) * Math.min(1, 0.35 + config.intensity * 0.65);
			ctx.drawImage(this.sprite, b.x + Math.sin(b.sway) * b.wide - r, b.y - r, r * 2, r * 2);
		}
		ctx.globalAlpha = 1;
	}

	resize(width: number, height: number): void {
		this.W = width;
		this.H = height;
		this.bubbles = Array.from({ length: Math.min(34, Math.round((width * height) / 48000)) }, () => this.make(true));
	}

	destroy(): void {
		this.ctx?.clearRect(0, 0, this.W, this.H);
		this.ctx = null;
		this.bubbles = [];
		this.sprite = null;
		this.spriteKey = '';
	}
}
