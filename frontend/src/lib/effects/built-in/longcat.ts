import type { AmbientEffect, EffectConfig } from '../types';

const POINTS = 110;
/** How far behind the tip the root of the tail is, in seconds of its own flight. */
const LENGTH = 7;

/**
 * Longcat — one very long striped tail winding slowly across the screen. Every point is where the tip
 * was a moment earlier, so the tail follows its own path and cannot tangle.
 */
export class LongcatEffect implements AmbientEffect {
	id = 'longcat';
	name = 'Longcat';
	description = 'A very long striped tail in pink and cyan that winds slowly across the screen — playful, soft, and infinite.';

	private ctx: CanvasRenderingContext2D | null = null;
	private W = 0;
	private H = 0;
	private time = 0;

	defaultConfig: EffectConfig = {
		color: '#ff7ac6',
		color2: '#7af0ff',
		color3: '#1a0f26',
		intensity: 1,
		size: 1,
		speed: 1,
	};

	init(canvas: HTMLCanvasElement, _config: EffectConfig): void {
		this.ctx = canvas.getContext('2d');
		this.time = Math.random() * 40;
		this.resize(window.innerWidth, window.innerHeight);
	}

	private at(t: number): [number, number] {
		return [
			this.W * (0.5 + 0.44 * Math.cos(t * 0.21) + 0.05 * Math.sin(t * 0.83)),
			this.H * (0.5 + 0.34 * Math.sin(t * 0.34) + 0.09 * Math.sin(t * 1.27)),
		];
	}

	render(deltaTime: number, config: EffectConfig): void {
		const ctx = this.ctx;
		if (!ctx) return;
		this.time += Math.min(deltaTime, 100) / 1000 * Math.max(0.05, config.speed ?? 1);

		const pink = this.rgb(config.color || this.defaultConfig.color!);
		const cyan = this.rgb(config.color2 || this.defaultConfig.color2!);
		const dark = this.rgb(config.color3 || this.defaultConfig.color3!);
		const mix = (a: number[], b: number[], t: number) => a.map((v, i) => v + (b[i] - v) * t);
		const width = 34 * Math.max(0.25, config.size ?? 1);
		const tail = Array.from({ length: POINTS }, (_, i) => this.at(this.time - (i / (POINTS - 1)) * LENGTH));

		// The tail is drawn solid and thinned out as a whole afterwards, so its joints never show.
		ctx.globalCompositeOperation = 'source-over';
		ctx.clearRect(0, 0, this.W, this.H);
		ctx.lineCap = 'round';
		ctx.lineJoin = 'round';
		for (let i = POINTS - 1; i > 0; i--) {
			const along = i / (POINTS - 1);
			const color = mix(pink, cyan, along);
			ctx.strokeStyle = `rgb(${(i % 11 < 3 ? mix(color, dark, 0.45) : color).map(Math.round).join(',')})`;
			ctx.lineWidth = Math.max(1, width * (1 - along) ** 0.7);
			ctx.beginPath();
			ctx.moveTo(...tail[i]);
			ctx.lineTo(...tail[i - 1]);
			ctx.stroke();
		}
		ctx.globalCompositeOperation = 'destination-in';
		ctx.fillStyle = `rgba(0, 0, 0, ${0.6 * Math.min(1, Math.max(0, config.intensity ?? 1))})`;
		ctx.fillRect(0, 0, this.W, this.H);
		if (!config.scenery) {
			ctx.globalCompositeOperation = 'destination-over';
			ctx.fillStyle = 'rgb(10, 8, 18)';
			ctx.fillRect(0, 0, this.W, this.H);
		}
		ctx.globalCompositeOperation = 'source-over';
	}

	resize(width: number, height: number): void {
		this.W = width;
		this.H = height;
	}

	destroy(): void {
		this.ctx?.clearRect(0, 0, this.W, this.H);
		this.ctx = null;
	}

	private rgb(hex: string): number[] {
		const clean = hex.replace('#', '');
		const parts = [0, 2, 4].map((from) => parseInt(clean.substring(from, from + 2), 16));
		return parts.every(Number.isFinite) ? parts : [255, 122, 198];
	}
}
