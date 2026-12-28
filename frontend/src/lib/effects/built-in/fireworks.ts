import type { AmbientEffect, EffectConfig } from '../types';

interface Spark {
	x: number;
	y: number;
	vx: number;
	vy: number;
	age: number;
	life: number;
	color: string;
}

/**
 * Fireworks — one slow burst at a time, high up, every few seconds. Sparks fade and droop; there is
 * never a flash: a burst opens over a fraction of a second and its light stays small.
 */
export class FireworksEffect implements AmbientEffect {
	id = 'fireworks';
	name = 'Fireworks';
	description = 'Slow, quiet bursts high over the fair.';

	defaultConfig: EffectConfig = { color: '#ff3d8b', color2: '#ffd426', color3: '#3fd5ff', intensity: 0.7, size: 1, speed: 1 };

	private ctx: CanvasRenderingContext2D | null = null;
	private sparks: Spark[] = [];
	private wait = 0;
	private W = 0;
	private H = 0;

	init(canvas: HTMLCanvasElement, _config: EffectConfig): void {
		this.ctx = canvas.getContext('2d');
		if (!this.ctx) return;
		const dpr = Math.min(window.devicePixelRatio || 1, 2);
		canvas.width = window.innerWidth * dpr;
		canvas.height = window.innerHeight * dpr;
		this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		this.resize(window.innerWidth, window.innerHeight);
		this.wait = 0.6;
	}

	private burst(config: EffectConfig): void {
		const colors = [config.color, config.color2 ?? '#ffd426', config.color3 ?? '#3fd5ff'];
		const color = colors[Math.floor(Math.random() * colors.length)];
		const x = this.W * (0.06 + Math.random() * 0.88);
		const y = this.H * (0.12 + Math.random() * 0.36);
		const reach = (90 + Math.random() * 110) * (config.size ?? 1);
		for (let ring = 0; ring < 2; ring++) {
			const count = ring ? 16 : 30;
			for (let i = 0; i < count; i++) {
				const angle = (i / count) * Math.PI * 2 + ring * 0.2;
				const speed = reach * (ring ? 0.55 : 1) * (0.94 + Math.random() * 0.12);
				this.sparks.push({ x, y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed, age: 0, life: 2 + Math.random() * 0.8, color: ring ? '#fff1d8' : color });
			}
		}
	}

	render(deltaTime: number, config: EffectConfig): void {
		const ctx = this.ctx;
		if (!ctx) return;
		const dt = Math.min(deltaTime, 100) / 1000 * (config.speed ?? 1);
		this.wait -= dt;
		if (this.wait <= 0) {
			this.burst(config);
			this.wait = 2.4 + Math.random() * 3;
		}
		ctx.clearRect(0, 0, this.W, this.H);
		ctx.lineCap = 'round';
		this.sparks = this.sparks.filter((spark) => spark.age < spark.life);
		for (const spark of this.sparks) {
			spark.age += dt;
			const drag = Math.exp(-1.9 * dt);
			spark.vx *= drag;
			spark.vy = spark.vy * drag + 24 * dt;
			spark.x += spark.vx * dt;
			spark.y += spark.vy * dt;
			const opened = Math.min(1, spark.age / 0.35);
			const left = 1 - spark.age / spark.life;
			ctx.globalAlpha = opened * left * left * config.intensity;
			ctx.strokeStyle = spark.color;
			ctx.lineWidth = 2.2;
			ctx.beginPath();
			ctx.moveTo(spark.x, spark.y);
			ctx.lineTo(spark.x - spark.vx * 0.09, spark.y - spark.vy * 0.09);
			ctx.stroke();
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
		this.sparks = [];
	}
}
