import type { LookCharacter } from '../theme/themeTypes';
import { loadLook } from '../theme/looks';
import { hasGraphicsCard, watchPresence } from './presence';
import { SCENE_MOTION, SCENE_VERTEX, sceneFragment } from './sceneMotion';

/** Slow things need few frames. */
const FRAME_MS = 40;
/** Seconds over which the still picture starts to move. */
const EASE = 2.5;

/** This many times two seconds in a row with fewer than 20 page frames a second, and the picture goes back to being still. */
const TOO_SLOW = 3;

/** Counts page frames and says when a machine has been struggling for long enough to stop. */
export function watchPace(): (now: number) => boolean {
	let since = 0, frames = 0, slow = 0;
	return (now) => {
		// The first frame, or the first after a rest.
		if (!since || now - since > 4000) { since = now; frames = 0; return false; }
		frames++;
		if (now - since < 2000) return false;
		slow = frames < 40 ? slow + 1 : 0;
		since = now; frames = 0;
		return slow >= TOO_SLOW;
	};
}

export interface Placement { url: string; tile: number; x: number; y: number }

/** Where the stylesheet put the picture, so that one place decides it. Null when it shows none. */
export function readPlacement(style: Pick<CSSStyleDeclaration, 'backgroundImage' | 'backgroundSize' | 'backgroundPosition'>): Placement | null {
	const url = /^url\((["']?)(.+)\1\)$/.exec(style.backgroundImage)?.[2];
	if (!url) return null;
	const [x, y] = style.backgroundPosition.split(' ').map((part) => (part.endsWith('%') ? parseFloat(part) / 100 : 0));
	return { url, tile: style.backgroundSize === 'cover' ? 0 : parseFloat(style.backgroundSize) || 0, x: x || 0, y: y || 0 };
}

const luminance = (hex: string) => [1, 3, 5].map((at) => (parseInt(hex.slice(at, at + 2), 16) / 255) ** 2.2).reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);

function build(gl: WebGLRenderingContext, motion: string): WebGLProgram | null {
	const program = gl.createProgram();
	if (!program) return null;
	for (const [type, source] of [[gl.VERTEX_SHADER, SCENE_VERTEX], [gl.FRAGMENT_SHADER, sceneFragment(motion)]] as const) {
		const shader = gl.createShader(type);
		if (!shader) return null;
		gl.shaderSource(shader, source);
		gl.compileShader(shader);
		if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
			console.warn('[LookScene] this picture stays still:', gl.getShaderInfoLog(shader));
			return null;
		}
		gl.attachShader(program, shader);
		gl.deleteShader(shader);
	}
	gl.linkProgram(program);
	return gl.getProgramParameter(program, gl.LINK_STATUS) ? program : null;
}

/**
 * Lays a moving copy of a look's picture exactly over the still one, inside `host`. Whatever goes wrong
 * (no WebGL, a picture that will not load, a lost context), the still picture is simply what remains.
 * It also remains where the processor would have to draw this: that takes one to two whole cores, and a
 * howling fan soothes nobody. The light ambient effects go on there. Returns the way to take it off again.
 */
export function mountScene(host: HTMLElement, character: LookCharacter, tones: readonly [string, string] | readonly string[]): () => void {
	const motion = SCENE_MOTION[character];
	if (!motion || !hasGraphicsCard()) return () => {};
	const canvas = document.createElement('canvas');
	let gone = false, frame = 0;
	const undo: (() => void)[] = [() => canvas.remove()];
	const leave = () => {
		if (gone) return;
		gone = true;
		cancelAnimationFrame(frame);
		for (const step of undo.reverse()) step();
	};

	void (async () => {
		await loadLook(character);
		if (gone) return;
		const place = readPlacement(getComputedStyle(document.body));
		if (!place) return;
		const image = new Image();
		image.src = place.url;
		await image.decode();
		if (gone) return;

		const gl = canvas.getContext('webgl', { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: 'low-power' });
		const program = gl && build(gl, motion);
		if (!gl || !program) return leave();
		undo.push(() => gl.getExtension('WEBGL_lose_context')?.loseContext());
		canvas.addEventListener('webglcontextlost', leave);
		gl.useProgram(program);
		gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
		gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
		const corner = gl.getAttribLocation(program, 'a_position');
		gl.enableVertexAttribArray(corner);
		gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);

		// A woven tile is drawn at the size it shows, so its threads stay as crisp as the browser makes them.
		const screen = Math.min(window.devicePixelRatio || 1, 2);
		let source: TexImageSource = image;
		if (place.tile) {
			const tile = Object.assign(document.createElement('canvas'), { width: Math.round(place.tile * screen), height: Math.round(place.tile * screen) });
			tile.getContext('2d')?.drawImage(image, 0, 0, tile.width, tile.height);
			source = tile;
		}
		gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, source);
		for (const [key, value] of [[gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE], [gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR]]) gl.texParameteri(gl.TEXTURE_2D, key, value);

		const at = (name: string) => gl.getUniformLocation(program, name);
		const time = at('u_time'), ease = at('u_ease');
		gl.uniform1f(at('u_tile'), place.tile);
		gl.uniform2f(at('u_tones'), luminance(tones[0]), luminance(tones[1]));

		let seconds = 0, last = 0;
		const struggles = watchPace();
		const paint = () => {
			gl.uniform1f(time, seconds);
			gl.uniform1f(ease, Math.min(1, seconds / EASE));
			gl.drawArrays(gl.TRIANGLES, 0, 3);
		};
		const fit = () => {
			const width = window.innerWidth, height = window.innerHeight;
			// More pixels than the picture has would only cost.
			const dense = place.tile ? screen : Math.min(screen, image.naturalWidth / width);
			canvas.width = Math.round(width * dense);
			canvas.height = Math.round(height * dense);
			gl.viewport(0, 0, canvas.width, canvas.height);
			const cover = place.tile ? 1 : Math.max(width / image.naturalWidth, height / image.naturalHeight);
			const left = place.tile ? 0 : (width - image.naturalWidth * cover) * place.x, top = place.tile ? 0 : (height - image.naturalHeight * cover) * place.y;
			gl.uniform2f(at('u_size'), canvas.width, canvas.height);
			gl.uniform2f(at('u_start'), left * dense, top * dense);
			// Snippets count in pixels of a 1920-wide picture, whatever the file's own size is.
			gl.uniform1f(at('u_scale'), dense * cover * (place.tile ? 1 : image.naturalWidth / 1920));
			paint();
		};
		const step = (now: number) => {
			if (struggles(now)) return leave();
			frame = requestAnimationFrame(step);
			if (now - last < FRAME_MS - 4) return;
			// Coming back to the page, it goes on from where it stopped.
			seconds += Math.min(now - last, 250) / 1000;
			last = now;
			paint();
		};
		fit();
		host.append(canvas);
		window.addEventListener('resize', fit);
		undo.push(() => window.removeEventListener('resize', fit));
		const presence = watchPresence((visible) => {
			cancelAnimationFrame(frame);
			if (!visible) return;
			last = performance.now();
			frame = requestAnimationFrame(step);
		});
		undo.push(() => presence.stop());
	})().catch((error) => {
		console.warn('[LookScene] this picture stays still:', error);
		leave();
	});
	return leave;
}
