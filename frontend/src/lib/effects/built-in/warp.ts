import type { AmbientEffect, EffectConfig } from '../types';

interface Star {
	/** Direction away from the point ahead. */
	angle: number;
	/** Distance still to fly: 1 is far ahead, near 0 has passed us. */
	depth: number;
	pace: number;
	width: number;
	second: boolean;
}

const NEAR = 0.05;

/**
 * Warp Speed — the jump: stars leave one point ahead and stretch into lines as they pass. The
 * middle, where people read, stays calm because a star is short and faint until it is close.
 */
export class WarpEffect implements AmbientEffect {
	id = 'warp';
	name = 'Warp Speed';
	paintsGround = true;
	description = 'Hyperspace star streaks streaming outward from a dark, calm center.';

	private ctx: CanvasRenderingContext2D | null = null;
	private stars: Star[] = [];
	private W = 0;
	private H = 0;

	defaultConfig: EffectConfig = {
		color: '#6bd4ff',
		color2: '#3d6ef2',
		color3: '#04070d',
		intensity: 1,
		size: 1,
		speed: 1,
	};

	init(canvas: HTMLCanvasElement, _config: EffectConfig): void {
		this.ctx = canvas.getContext('2d');
		this.resize(window.innerWidth, window.innerHeight);
	}

	private make(anywhere: boolean): Star {
		return {
			angle: Math.random() * Math.PI * 2,
			depth: anywhere ? NEAR + Math.random() * (1 - NEAR) : 0.85 + Math.random() * 0.15,
			pace: 0.6 + Math.random() * 0.8,
			width: 0.6 + Math.random() * 1.3,
			second: Math.random() < 0.38,
		};
	}

	render(deltaTime: number, config: EffectConfig): void {
		const ctx = this.ctx;
		if (!ctx) return;
		if (config.scenery) {
			ctx.clearRect(0, 0, this.W, this.H);
		} else {
			ctx.fillStyle = config.color3 || this.defaultConfig.color3!;
			ctx.fillRect(0, 0, this.W, this.H);
		}

		const dt = Math.min(deltaTime, 100) / 1000 * (config.speed ?? 1);
		const intensity = Math.min(1, Math.max(0, config.intensity ?? 1));
		const size = config.size ?? 1;
		const cx = this.W * 0.5, cy = this.H * 0.46;
		const reach = Math.hypot(this.W, this.H) * 0.055;
		ctx.lineCap = 'round';

		for (const star of this.stars) {
			star.depth -= star.pace * dt * 0.16;
			if (star.depth < NEAR) Object.assign(star, this.make(false));
			// Perspective: distance from the middle grows as 1 / depth, and so does the line behind it.
			const head = reach / star.depth - reach;
			const tail = reach / (star.depth + 0.018 + star.pace * 0.02) - reach;
			const near = 1 - star.depth;
			const dx = Math.cos(star.angle), dy = Math.sin(star.angle) * 0.8;
			ctx.strokeStyle = (star.second ? config.color2 : config.color) || this.defaultConfig.color;
			ctx.lineWidth = star.width * size * (0.5 + near * 1.1);
			ctx.globalAlpha = intensity * near * near * 0.75;
			ctx.beginPath();
			ctx.moveTo(cx + dx * tail, cy + dy * tail);
			ctx.lineTo(cx + dx * head, cy + dy * head);
			ctx.stroke();
		}
		ctx.globalAlpha = 1;
	}

	resize(width: number, height: number): void {
		this.W = width;
		this.H = height;
		this.stars = Array.from({ length: Math.min(260, Math.max(90, Math.round((width * height) / 7000))) }, () => this.make(true));
	}

	destroy(): void {
		this.ctx?.clearRect(0, 0, this.W, this.H);
		this.ctx = null;
		this.stars = [];
	}
}
