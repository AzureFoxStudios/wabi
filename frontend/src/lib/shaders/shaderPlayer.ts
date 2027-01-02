/**
 * Plays one shader on a canvas, and stays careful: a stranger's program can hang a graphics card.
 *
 * It starts at 96 pixels across and waits for the card after every frame. Only when a few of them came back
 * fast does the next size follow, and never more than one frame is on its way. A frame that does not come back,
 * a program that takes too long to make, or a card that gives up over a frame ends it: then `ontrouble` says `heavy`,
 * and nothing here tries again by itself. A card that goes away while it had nothing to do for us is `taken`:
 * a computer that slept, a new driver, another page. When frames are slow, two are drawn aside, where
 * nobody sees them: what the faster one takes is the shader's own doing, and the rest is a page or a computer that is busy.
 * Only the graphics program of a file runs, and nothing is fetched.
 *
 * It draws on a flat field or on a thing (thingStage.ts). A file made for a flat screen is painted first, and the thing wears it.
 */
import { ownPicture } from './ownPictures';
import { sizeOf } from './tokens';
import type { Mesh } from './things';
import { CORNER_NAMES, nearedLook, ThingStage, turnedLook, type Look } from './thingStage';
import { troubleFrom, type Given, type Knob, type OwnPicture, type PictureKnob, type ShaderPlan, type Trouble } from './plan';
import { valueIn, type KnobValues } from './shaderFile';

/** How wide it is drawn, step by step. */
const WIDTHS = [96, 240, 480, 720, 960, 1280, 1920];
/** A frame may take this long before a bigger size is tried, and no longer than the second before it goes back to a smaller one. */
const EASY = 24, HARD = 55;
/** At the smallest size frames that take this long are too much, once they did for a while: the computer may have been busy
 * with something else. One that never comes is given up after the last of these: the first ones took up to five
 * seconds on a busy machine, and a shorter wait spares the card nothing, because what was sent cannot be called back. */
const TOO_MUCH = 260, FOR_A_WHILE = 5000, GIVEN_UP = 8000;
/** Two in a row that take this long say enough. The card does nothing else meanwhile, and some computers stand still for it. */
const SECONDS = 2000;
/** A card that goes away this soon after it got something to do did not break over it. */
const AT_ONCE = 1000;
/** How often slow frames are held against one that is drawn aside. */
const ASIDE = 1500;
/** Making the program takes this long at most. */
const MAKING = 12000;
/** A check on a machine without a graphics card waits longer before it gives up, so that it does not hang on how busy that is. */
const patience = (): number => (globalThis as { __wabiShaderPatience?: number }).__wabiShaderPatience ?? 1;

/** A look this much later than the one before says too little about when the frame was there. */
const HELD_UP = 50;
/** What a frame drawn aside took: it was still missing at the last look but one, and there at the last one. Null when the page was held
 * up in between. Then it can be the page or the shader, and neither may be taken for granted. */
export const costAside = (sent: number, missed: number, there: number): number | null => (there - missed > HELD_UP ? null : (missed + there) / 2 - sent);

/** Whether sixty frames a second cost nothing. It goes by the middle one of the last frames, and what it once said holds until that is
 * clearly wrong: one late frame is somebody else's doing, and a picture that changes its pace all the time looks worse than a slow one. */
export const costsNothing = (paces: number[], was: boolean): boolean => (paces.length < 3 ? was : middleOf(paces) < (was ? 13 : 9));
const middleOf = (all: number[]): number => [...all].sort((a, b) => a - b)[all.length >> 1];

/** Only one shader of the page plays at a time. */
let playing: ShaderPlayer | null = null;
/** Whether one does, so that none takes its place by itself. */
export const onePlays = (): boolean => playing !== null;

export interface PlayerWishes {
	/** As wide as it is on the screen, in real pixels. */
	room: () => number;
	most: number;
	frames: 30 | 60;
	/** What it lies on, how that is looked at first, and the colour behind it. Without one it is flat. */
	thing?: { mesh: Mesh; look: Look; ground: number[] };
	ontrouble: (trouble: Trouble) => void;
	/** Its first frame is here. */
	onshown: () => void;
	/** Another shader took the stage, or this one was stopped: `still` is its last frame. */
	onstopped: (still: HTMLCanvasElement | null) => void;
}

export type Picture = ImageBitmap | OwnPicture;

/** A written colour as light. */
const shining = (one: number): number => (one <= 0.04045 ? one / 12.92 : ((one + 0.055) / 1.055) ** 2.4);

export class ShaderPlayer {
	private gl: WebGL2RenderingContext | null = null;
	private program: WebGLProgram | null = null;
	private places = new Map<string, WebGLUniformLocation | null>();
	private textures = new Map<string, { texture: WebGLTexture; width: number; height: number; unit: number }>();
	private pictures = new Map<string, Picture>();
	private values: KnobValues = {};
	private corners = 0;
	private field: WebGLVertexArrayObject | null = null;
	private stage: ThingStage | null = null;
	/** What a thing wears: as big as it is drawn, and no bigger than is of use. */
	private coat: { into: WebGLFramebuffer; width: number; height: number } | null = null;
	private step = 0;
	/** Since when even the smallest size is too much. */
	private slowSince = 0;
	/** How many times in a row it was. */
	private slow = 0;
	private paces: number[] = [];
	private quick = false;
	/** What the last frame on the screen took. */
	private took = 0;
	/** When the card got what it is at, also while nobody could see it. */
	private given = 0;
	/** Where a frame is drawn that nobody sees, and when the last one was. */
	private aside: { into: WebGLFramebuffer; color: WebGLRenderbuffer; depth: WebGLRenderbuffer; width: number; height: number } | null = null;
	private asideAt = -Infinity;
	/** The first of two: one alone may have met something else. */
	private asideTook = 0;
	/** How many in a row said nothing, because the page was held up. */
	private unsure = 0;
	/** How often a still picture was held against one, at the size it has. */
	private asked = 0;
	/** When the frame on its way, or the program, was still missing. */
	private missed = 0;
	/** How often it was looked for a frame that is overdue. */
	private late = 0;
	/** The frame that is on its way is such a one. */
	private unshown = false;
	/** What a frame takes on a computer that is too busy for more: it gets as long a pause after each. */
	private breath = 0;
	private skip = 1;
	/** Sizes that were too much: how often, and when they may be tried again. It can have been the page that was busy. */
	private fell = new Map<number, { times: number; until: number }>();
	private fence: WebGLSync | null = null;
	private sent = 0;
	/** The page was hidden while the last frame was on its way, so what it took says nothing. */
	private unseen = false;
	private clock = 0;
	private last = 0;
	private frame = 0;
	private timer = 0;
	private again = 0;
	private moving = false;
	private wanted = false;
	/** Nobody can see it: nothing is drawn until somebody can. */
	private resting = false;
	private shown = false;
	private over = false;
	private pointer = { x: 0, y: 0, pressed: false, fromX: 0, fromY: 0, known: false };
	private accent = [0.55, 0.8, 0.85];

	constructor(private canvas: HTMLCanvasElement, private plan: ShaderPlan, private wishes: PlayerWishes) {
		canvas.addEventListener('webglcontextlost', this.lost);
	}

	private lost = (event: Event) => { event.preventDefault(); this.taken('the card gave up'); };

	/** How wide it is drawn now, and how often: what a check reads. */
	get state() { return { width: this.canvas.width, height: this.canvas.height, moving: this.moving, clock: this.clock, frames: this.frame }; }

	/** Makes the program and draws its first frame. */
	async begin(moving: boolean): Promise<void> {
		playing?.stop();
		playing = this;
		const gl = this.gl = this.canvas.getContext('webgl2', { alpha: true, antialias: !!this.wishes.thing, depth: !!this.wishes.thing, premultipliedAlpha: false, powerPreference: 'low-power' });
		if (!gl) return this.end({ why: 'no_drawing' });
		this.given = this.missed = performance.now();
		const later = gl.getExtension('KHR_parallel_shader_compile');
		const made = (kind: number, text: string) => { const one = gl.createShader(kind)!; gl.shaderSource(one, text); gl.compileShader(one); return one; };
		const vertex = made(gl.VERTEX_SHADER, this.plan.vertex), fragment = made(gl.FRAGMENT_SHADER, this.plan.fragment), program = gl.createProgram()!;
		gl.attachShader(program, vertex); gl.attachShader(program, fragment);
		CORNER_NAMES.forEach((name, at) => gl.bindAttribLocation(program, at, name));
		gl.linkProgram(program);
		for (const from = performance.now(); later && !gl.getProgramParameter(program, later.COMPLETION_STATUS_KHR); ) {
			if (performance.now() - from > MAKING * patience()) return this.heavy('it was not made in time');
			await new Promise((done) => setTimeout(done, 30));
			if (this.over) return;
			this.missed = performance.now();
		}
		if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
			if (gl.isContextLost()) return this.taken('the card gave up while it was made');
			const wrong = !gl.getShaderParameter(fragment, gl.COMPILE_STATUS) ? troubleFrom(gl.getShaderInfoLog(fragment), this.plan.before.fragment)
				: !gl.getShaderParameter(vertex, gl.COMPILE_STATUS) ? troubleFrom(gl.getShaderInfoLog(vertex), this.plan.before.vertex) : { why: 'unreadable' as const };
			console.warn('[shader] not made', gl.getShaderInfoLog(fragment), gl.getShaderInfoLog(vertex), gl.getProgramInfoLog(program));
			return this.end(wrong);
		}
		this.program = program;
		gl.useProgram(program);
		this.lay(gl);
		const { thing } = this.wishes;
		if (thing) this.stage = new ThingStage(gl, thing.mesh, thing.look, thing.ground);
		gl.disable(gl.BLEND);
		for (const name of this.pictureNames()) this.hang(name);
		for (const { name, type, length } of this.plan.blanks) this.leaveBlank(name, type, length);
		this.moving = moving;
		// A still picture from the very beginning is often an empty one.
		if (!moving) this.clock = 2;
		this.wanted = true;
		this.last = performance.now();
		this.next();
	}

	/** The field that is painted: many small squares, so that one that moves its corners can bend. */
	private lay(gl: WebGL2RenderingContext) {
		const across = this.plan.roomy ? 24 : 1, all: number[] = [];
		for (let y = 0; y < across; y++) for (let x = 0; x < across; x++)
			for (const [right, down] of [[0, 0], [1, 0], [0, 1], [0, 1], [1, 0], [1, 1]]) all.push((x + right) / across, (y + down) / across);
		gl.bindVertexArray(this.field = gl.createVertexArray());
		gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
		gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(all), gl.STATIC_DRAW);
		gl.enableVertexAttribArray(0);
		gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
		gl.bindVertexArray(null);
		this.corners = all.length / 2;
	}

	private place(name: string): WebGLUniformLocation | null {
		if (!this.places.has(name)) this.places.set(name, this.gl!.getUniformLocation(this.program!, name));
		return this.places.get(name)!;
	}

	private pictureNames(): string[] {
		return [...this.plan.knobs.filter((knob) => knob.kind === 'picture').map((knob) => knob.name), ...(this.plan.language !== 'godot' ? [] : this.plan.solid ? [] : ['TEXTURE']), ...(this.plan.behind.length || (this.plan.language === 'godot' && !this.plan.solid) ? ['behind'] : []), ...(this.plan.depth.length ? ['depth'] : [])];
	}

	/** A picture under a name: one of the post, or one of ours. `TEXTURE` is what Godot paints on, `behind` what lies under it. */
	setPicture(name: string, picture: Picture) {
		const before = this.pictures.get(name);
		if (before && typeof before !== 'string') before.close();
		if (this.over) { if (typeof picture !== 'string') picture.close(); return; }
		this.pictures.set(name, picture);
		if (this.program) { this.hang(name); this.redraw(); }
	}

	private hang(name: string) {
		const gl = this.gl!, colors = this.plan.solid && name === 'behind', knob = this.plan.knobs.find((one): one is PictureKnob => one.kind === 'picture' && one.name === name);
		const wanted = this.pictures.get(name) ?? knob?.own ?? (name === 'depth' ? 'black' : name === 'behind' && this.plan.solid ? 'scene' : name === 'TEXTURE' && !this.plan.sprite ? 'white' : 'sprite');
		const own = wanted === 'drawn' ? knob?.drawn : undefined, source = own ?? (typeof wanted === 'string' ? ownPicture(wanted, this.plan.language === 'godot') : wanted);
		const there = this.textures.get(name) ?? { texture: gl.createTexture()!, unit: this.textures.size, width: 1, height: 1 };
		Object.assign(there, { width: source.width, height: source.height });
		this.textures.set(name, there);
		gl.activeTexture(gl.TEXTURE0 + there.unit);
		gl.bindTexture(gl.TEXTURE_2D, there.texture);
		gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, !this.plan.topDown);
		// On a thing light is worked out, which needs colours as they shine and not as they are written down.
		const inside = colors || (this.plan.solid && knob?.colors) ? gl.SRGB8_ALPHA8 : gl.RGBA;
		if (!own) gl.texImage2D(gl.TEXTURE_2D, 0, inside, gl.RGBA, gl.UNSIGNED_BYTE, source as TexImageSource);
		else if (own.data instanceof Float32Array) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, own.width, own.height, 0, gl.RGBA, gl.FLOAT, own.data);
		else gl.texImage2D(gl.TEXTURE_2D, 0, inside, own.width, own.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(own.data.buffer));
		// A run of colours or a curve is smooth as it is, and smaller copies of a curve are more than every card can make.
		if (!own) gl.generateMipmap(gl.TEXTURE_2D);
		const edge = !knob || knob.clamp ? gl.CLAMP_TO_EDGE : gl.REPEAT;
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, edge);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, edge);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, knob?.sharp ? gl.NEAREST : own ? gl.LINEAR : gl.LINEAR_MIPMAP_LINEAR);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, knob?.sharp ? gl.NEAREST : gl.LINEAR);
		gl.useProgram(this.program);
		const at = (one: string) => gl.uniform1i(this.place(one), there.unit);
		if (name === 'TEXTURE') at('wabi_TEXTURE');
		else if (name === 'behind') this.plan.behind.forEach(at);
		else if (name === 'depth') this.plan.depth.forEach(at);
		else at(this.plan.programName[name] ?? name);
	}

	/** A kind of picture that nobody has one of, such as a stack of them. Two kinds under one number, and the browser draws nothing. */
	private leaveBlank(name: string, type: string, length?: number) {
		const gl = this.gl!, unit = this.textures.size, texture = gl.createTexture()!, whole = type.startsWith('sampler') ? null : type[0];
		const kind = type.endsWith('2DArray') ? gl.TEXTURE_2D_ARRAY : type.endsWith('3D') ? gl.TEXTURE_3D : type.endsWith('Cube') ? gl.TEXTURE_CUBE_MAP : gl.TEXTURE_2D;
		const [inside, format, parts] = whole === 'i' ? [gl.RGBA8I, gl.RGBA_INTEGER, gl.BYTE] : whole === 'u' ? [gl.RGBA8UI, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE] : [gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE];
		const white = whole === 'i' ? new Int8Array(4).fill(127) : new Uint8Array(4).fill(255);
		this.textures.set(`blank ${name}`, { texture, unit, width: 1, height: 1 });
		gl.activeTexture(gl.TEXTURE0 + unit);
		gl.bindTexture(kind, texture);
		gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
		if (kind === gl.TEXTURE_2D_ARRAY || kind === gl.TEXTURE_3D) gl.texImage3D(kind, 0, inside, 1, 1, 1, 0, format, parts, white);
		else for (const side of kind === gl.TEXTURE_CUBE_MAP ? [0, 1, 2, 3, 4, 5].map((n) => gl.TEXTURE_CUBE_MAP_POSITIVE_X + n) : [kind]) gl.texImage2D(side, 0, inside, 1, 1, 0, format, parts, white);
		gl.texParameteri(kind, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
		gl.texParameteri(kind, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
		gl.uniform1iv(this.place(length === undefined ? name : `${name}[0]`), Array(length ?? 1).fill(unit));
	}

	/** The shape of what is painted, width through height. */
	get shape(): number {
		if (this.wishes.thing) return 4 / 3;
		const on = this.pictures.get('TEXTURE');
		if (this.plan.sprite && on && typeof on !== 'string') return Math.min(3, Math.max(1 / 3, on.width / on.height));
		return this.plan.wide ? 16 / 9 : 1;
	}

	set(values: KnobValues) { this.values = values; this.redraw(); }
	setAccent(color: number[]) { this.accent = color; }

	/** Where the pointer is, from 0 to 1 and from the bottom left. */
	point(x: number, y: number, pressed: boolean) {
		const one = this.pointer;
		if (pressed && !one.pressed) { one.fromX = x; one.fromY = y; }
		Object.assign(one, { x, y, pressed, known: true });
		if (!this.moving && this.plan.given.some(({ feed }) => feed === 'pointer' || feed === 'pointer01' || feed === 'press')) this.redraw();
	}

	/** Turns what it lies on: parts of a whole turn, to the right and down. */
	turn(right: number, down: number) { if (this.stage) { this.stage.look = turnedLook(this.stage.look, right, down); this.redraw(); } }
	near(by: number) { if (this.stage) { this.stage.look = nearedLook(this.stage.look, by); this.redraw(); } }
	get look(): Look | null { return this.stage?.look ?? null; }

	play() { if (this.over || this.moving) return; this.moving = true; this.slow = 0; this.last = performance.now(); this.redraw(); }
	pause() { this.moving = false; }
	/** Out of sight, or in a hidden tab. */
	rest(on: boolean) {
		if (this.resting === on) return;
		this.resting = on;
		if (on && this.fence) this.unseen = true;
		this.slow = this.asideTook = 0;
		this.last = performance.now();
		if (!on) this.next();
	}

	private redraw() { if (this.over) return; this.wanted = true; this.next(); }

	private put(name: string, type: string, value: number[], length?: number) {
		const gl = this.gl!, at = this.place(length === undefined ? name : `${name}[0]`), size = sizeOf(type);
		if (!at || !size) return;
		if (type.startsWith('mat')) { const all = Float32Array.from(value); if (size === 4) gl.uniformMatrix2fv(at, false, all); else if (size === 9) gl.uniformMatrix3fv(at, false, all); else gl.uniformMatrix4fv(at, false, all); return; }
		const all = length === undefined ? Array.from({ length: size }, (_, n) => value[n] ?? 0) : value;
		if (/^(float|vec)/.test(type)) { if (size === 1) gl.uniform1fv(at, all); else if (size === 2) gl.uniform2fv(at, all); else if (size === 3) gl.uniform3fv(at, all); else gl.uniform4fv(at, all); }
		else if (type.startsWith('u')) { if (size === 1) gl.uniform1uiv(at, all); else if (size === 2) gl.uniform2uiv(at, all); else if (size === 3) gl.uniform3uiv(at, all); else gl.uniform4uiv(at, all); }
		else if (size === 1) gl.uniform1iv(at, all); else if (size === 2) gl.uniform2iv(at, all); else if (size === 3) gl.uniform3iv(at, all); else gl.uniform4iv(at, all);
	}

	private fed(one: Given, width: number, height: number): number[] {
		const { x, y, pressed, fromX, fromY, known } = this.pointer, now = new Date();
		switch (one.feed) {
			case 'time': return [this.clock];
			case 'size': return [width, height, 1, 1];
			case 'pointer': return known ? [x * width, y * height, x * width, y * height] : [width / 2, height / 2, 0, 0];
			case 'pointer01': return known ? [x, y] : [0.5, 0.5];
			// As the place where `iMouse` comes from has it: it moves while pressed, and keeps where that began.
			case 'press': return fromX || fromY ? [x * width, y * height, fromX * width * (pressed ? 1 : -1), -fromY * height] : [0, 0, 0, 0];
			case 'delta': return [1 / this.wishes.frames];
			case 'frame': return [this.frame];
			case 'rate': return [this.wishes.frames];
			case 'date': return [now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds()];
			case 'active': return [1];
			case 'accent': return this.accent;
			case 'picture-sizes': return [0, 1, 2, 3].flatMap((n) => { const there = this.textures.get(`iChannel${n}`); return [there?.width ?? 1, there?.height ?? 1, 1]; });
			default: return one.value ?? [];
		}
	}

	private draw() {
		const gl = this.gl!, now = performance.now(), shape = this.shape;
		if (this.moving && !this.unshown) this.clock += Math.min(0.25, (now - this.last) / 1000);
		if (!this.unshown) this.last = now;
		const width = this.unshown ? this.canvas.width : Math.min(WIDTHS[this.step], this.most()), height = this.unshown ? this.canvas.height : Math.max(1, Math.round(width / shape));
		if (this.canvas.width !== width || this.canvas.height !== height) { this.canvas.width = width; this.canvas.height = height; }
		if (this.plan.solid) this.drawSolid(width, height);
		else if (this.stage) {
			const side = Math.min(1024, this.canvas.width), low = this.wishes.thing!.mesh.wraps ? side / 2 : side;
			this.coatOf(side, low);
			this.paint(side, low, side / low);
			gl.bindFramebuffer(gl.FRAMEBUFFER, this.unshown ? this.aside!.into : null);
			gl.activeTexture(gl.TEXTURE0 + this.textures.get('coat')!.unit);
			gl.generateMipmap(gl.TEXTURE_2D);
			gl.viewport(0, 0, width, height);
			this.stage.clear(null);
			this.stage.wear(this.textures.get('coat')!.unit, width / height);
		} else this.paint(width, height, shape);
		if (!this.unshown) this.frame += 1;
	}

	/** The same frame again where nobody sees it, so that the page has nothing to do with it. */
	private drawAside() {
		const gl = this.gl!, { width, height } = this.canvas;
		const aside = this.aside ??= { into: gl.createFramebuffer()!, color: gl.createRenderbuffer()!, depth: gl.createRenderbuffer()!, width: 0, height: 0 };
		gl.bindFramebuffer(gl.FRAMEBUFFER, aside.into);
		if (aside.width !== width || aside.height !== height) {
			// With edges as smooth as the canvas has them, because they cost something too.
			gl.bindFramebuffer(gl.FRAMEBUFFER, null);
			const smooth = gl.getParameter(gl.SAMPLES) as number;
			gl.bindFramebuffer(gl.FRAMEBUFFER, aside.into);
			for (const [buffer, kind, at] of [[aside.color, gl.RGBA8, gl.COLOR_ATTACHMENT0], [aside.depth, gl.DEPTH_COMPONENT16, gl.DEPTH_ATTACHMENT]] as const) {
				gl.bindRenderbuffer(gl.RENDERBUFFER, buffer);
				gl.renderbufferStorageMultisample(gl.RENDERBUFFER, smooth, kind, width, height);
				gl.framebufferRenderbuffer(gl.FRAMEBUFFER, at, gl.RENDERBUFFER, buffer);
			}
			Object.assign(aside, { width, height });
		}
		this.unshown = true;
		this.draw();
		gl.bindFramebuffer(gl.FRAMEBUFFER, null);
		this.asideAt = performance.now();
		this.send(this.asideAt);
	}

	/** The flat field, on the canvas or on what a thing wears. */
	private paint(width: number, height: number, shape: number) {
		const gl = this.gl!;
		gl.useProgram(this.program);
		gl.viewport(0, 0, width, height);
		gl.clearColor(0, 0, 0, 0);
		gl.clear(gl.COLOR_BUFFER_BIT);
		if (this.plan.language === 'godot') {
			const on = this.textures.get('TEXTURE')!, own = this.plan.sprite && typeof this.pictures.get('TEXTURE') !== 'undefined' && typeof this.pictures.get('TEXTURE') !== 'string';
			const field = own ? [on.width, on.height] : [512, 512 / shape];
			this.put('wabi_TIME', 'float', [this.clock]);
			this.put('wabi_size', 'vec2', [width, height]);
			this.put('wabi_TEXTURE_PIXEL_SIZE', 'vec2', [1 / on.width, 1 / on.height]);
			this.put('wabi_field', 'vec2', field);
			// Room for corners that move. What lies on a thing ends where the thing does.
			this.put('wabi_room', 'float', [this.plan.roomy && !this.stage ? 0.8 : 1]);
		}
		this.feed(width, height);
		gl.bindVertexArray(this.field);
		gl.drawArrays(gl.TRIANGLES, 0, this.corners);
		gl.bindVertexArray(null);
	}

	private drawSolid(width: number, height: number) {
		const gl = this.gl!, stage = this.stage!, { view, back, projection, unprojected } = stage.matrices(width / height);
		gl.viewport(0, 0, width, height);
		stage.clear(this.textures.get('behind')?.unit ?? null);
		gl.useProgram(this.program);
		this.put('wabi_TIME', 'float', [this.clock]);
		this.put('wabi_size', 'vec2', [width, height]);
		this.put('wabi_MODEL_MATRIX', 'mat4', [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
		this.put('wabi_VIEW_MATRIX', 'mat4', view);
		this.put('wabi_INV_VIEW_MATRIX', 'mat4', back);
		this.put('wabi_projection', 'mat4', projection);
		this.put('wabi_INV_PROJECTION_MATRIX', 'mat4', unprojected);
		this.feed(width, height);
		stage.draw(this.plan.solid!);
	}

	/** What the file asks for by name, and what its sliders say. */
	private feed(width: number, height: number) {
		for (const one of this.plan.given) this.put(one.name, one.type, this.fed(one, width, height), one.length);
		for (const knob of this.plan.knobs) {
			if (knob.kind === 'picture') continue;
			const value = valueIn(this.values, knob.name) ?? knob.start;
			this.put(this.plan.programName[knob.name] ?? knob.name, knob.type, knob.kind === 'color' && this.plan.solid ? value.map((one, n) => (n < 3 ? shining(one) : one)) : value);
		}
	}

	private coatOf(width: number, height: number) {
		const gl = this.gl!;
		if (!this.coat) {
			this.coat = { into: gl.createFramebuffer()!, width: 0, height: 0 };
			this.textures.set('coat', { texture: gl.createTexture()!, unit: this.textures.size, width: 1, height: 1 });
		}
		const { texture, unit } = this.textures.get('coat')!;
		gl.activeTexture(gl.TEXTURE0 + unit);
		gl.bindTexture(gl.TEXTURE_2D, texture);
		if (this.coat.width !== width || this.coat.height !== height) {
			gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
			gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
			// Seen from the side it stays sharp, where the card can do that.
			const sharp = gl.getExtension('EXT_texture_filter_anisotropic');
			if (sharp) gl.texParameterf(gl.TEXTURE_2D, sharp.TEXTURE_MAX_ANISOTROPY_EXT, 4);
			Object.assign(this.coat, { width, height });
		}
		gl.bindFramebuffer(gl.FRAMEBUFFER, this.coat.into);
		gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
	}

	private most(): number { return Math.max(96, Math.min(this.wishes.most, Math.round(this.wishes.room()))); }

	/** One frame is on its way at most: the next one waits until the card is through with it. */
	private next() {
		if (this.over || this.resting || !this.program || this.fence || this.timer || !(this.wanted || this.moving)) return;
		const wait = this.shown && this.moving ? Math.max(0, Math.max(1000 / this.pace(), 2 * this.breath) - (performance.now() - this.sent) - 2) : 0;
		this.timer = window.setTimeout(() => requestAnimationFrame(() => {
			this.timer = 0;
			if (this.over || this.resting || !this.gl) return;
			this.wanted = false;
			const now = performance.now();
			this.draw();
			this.send(now);
		}), wait);
	}

	/** Sends off what was drawn, and waits for the card to be through with it. */
	private send(now: number) {
		this.sent = this.missed = this.given = now;
		this.fence = this.gl!.fenceSync(this.gl!.SYNC_GPU_COMMANDS_COMPLETE, 0);
		this.gl!.flush();
		this.wait();
	}

	/** Thirty frames a second, and sixty only where that costs nothing. */
	private pace(): number { return this.wishes.frames === 60 && this.quick ? 60 : 30; }

	private wait() {
		this.timer = window.setTimeout(() => {
			this.timer = 0;
			const gl = this.gl;
			if (this.over || !gl || !this.fence) return;
			// A hidden page gets its answers late, and that is not the shader's doing.
			if (document.hidden) { this.sent = performance.now(); this.unseen = true; }
			const state = gl.clientWaitSync(this.fence, 0, 0), took = performance.now() - this.sent;
			if (gl.isContextLost() || state === gl.WAIT_FAILED) return this.taken('the card gave up');
			// A page that stood still itself has to look a few times before it knows.
			if (state === gl.TIMEOUT_EXPIRED && !document.hidden) this.missed = performance.now();
			if (state === gl.TIMEOUT_EXPIRED) return took > GIVEN_UP * patience() && ++this.late > 20 ? this.heavy(`a frame did not come back for ${Math.round(took)} ms`) : this.wait();
			this.late = 0;
			gl.deleteSync(this.fence);
			this.fence = null;
			if (!this.shown) { this.shown = true; this.wishes.onshown(); }
			const { unseen, unshown } = this;
			this.unseen = this.unshown = false;
			if (unseen) this.wanted ||= WIDTHS[this.step] < this.most(); else if (unshown) this.compare(costAside(this.sent, this.missed, performance.now()), took); else this.weigh(took);
			this.next();
		}, 3);
	}

	/** What the last frames took decides over the size of the next ones. */
	private weigh(took: number) {
		// The first one of a size carries what the card had to get ready.
		if (this.skip > 0) { this.skip -= 1; if (took < TOO_MUCH * 4) { this.wanted ||= WIDTHS[this.step] < this.most(); return; } }
		this.paces = [...this.paces.slice(-5), took];
		this.quick = costsNothing(this.paces, this.quick);
		this.took = took;
		if (this.paces.length < 3 && took < TOO_MUCH * 4) { this.wanted ||= WIDTHS[this.step] < this.most(); return; }
		const middle = middleOf(this.paces);
		this.breath = middle > TOO_MUCH ? Math.min(middle, 500) : 0;
		if (middle < this.easy()) return this.judge(middle);
		// Slow, but whose doing is it?
		const wait = this.asideAt + ASIDE - performance.now();
		if (wait <= 0) this.drawAside(); else if (!this.moving) this.later(wait);
	}

	/** Two are drawn aside, and the faster one counts: the first one of a size has to get its buffers ready, too.
	 * A page that is held up looks late. Such a one is left out, but not for ever: after three of them the whole time counts. */
	private compare(cost: number | null, whole: number) {
		if (cost === null && ++this.unsure <= 3) { this.asideTook = 0; if (!this.moving) this.later(ASIDE); return; }
		if (cost !== null) this.unsure = 0;
		// That alone is no reason for the short way out.
		this.settle(cost ?? Math.min(whole, SECONDS * patience()));
	}

	private settle(took: number) {
		if (!this.asideTook && took >= this.easy() && took < TOO_MUCH * 4) { this.asideTook = took; return this.drawAside(); }
		const cost = Math.min(took, this.asideTook || took);
		this.asideTook = 0;
		// Nothing asks for another frame while it stands still, so it asks a few times by itself and then leaves it at that.
		if (!this.moving && cost >= this.easy() && this.asked < 5) this.later(ASIDE * 2 ** this.asked++);
		this.judge(cost);
	}

	private later(wait: number) { clearTimeout(this.again); this.again = window.setTimeout(() => this.redraw(), wait + 20); }

	/** A picture that stands still may take its time: it is drawn once, and never gets coarser again. */
	private easy(): number { return this.moving ? EASY : TOO_MUCH / 3; }

	/** `middle` is what a frame of this size costs the card. */
	private judge(middle: number) {
		const step = (by: number) => { this.step += by; this.paces = []; this.skip = 1; this.asideAt = -Infinity; this.asked = 0; this.wanted = true; };
		if (middle <= TOO_MUCH) this.slow = 0;
		else if (!this.slow) this.slowSince = performance.now();
		if (this.moving && middle > HARD) {
			if (this.step > 0) {
				const times = (this.fell.get(this.step)?.times ?? 0) + 1;
				this.fell.set(this.step, { times, until: performance.now() + 1000 * 4 ** times });
				step(-1);
			} else if (middle > TOO_MUCH) {
				// One that takes seconds need not be asked as often.
				if (Math.min(middle, this.took) > SECONDS * patience() || ((this.slow += middle < TOO_MUCH * 4 ? 1 : 2) > 2 && performance.now() - this.slowSince > FOR_A_WHILE * patience())) this.heavy(`its frames take ${Math.round(middle)} ms`);
				else this.wanted = true;
			}
			return;
		}
		const bigger = WIDTHS[this.step + 1];
		// What a frame takes is mostly waiting when it is small, so the next size is tried and not worked out.
		if (!bigger || WIDTHS[this.step] >= this.most() || middle >= this.easy()) return;
		const wait = (this.fell.get(this.step + 1)?.until ?? 0) - performance.now();
		if (wait <= 0) return step(1);
		// Nothing asks for another frame while it stands still, and it should not stay a coarse one.
		if (!this.moving) this.later(wait);
	}

	/** The last frame as a plain picture, for when the card is let go. */
	private still(): HTMLCanvasElement | null {
		if (!this.shown || !this.gl || this.gl.isContextLost()) return null;
		const moving = this.moving;
		this.moving = this.unshown = false;
		this.draw();
		this.moving = moving;
		const copy = Object.assign(document.createElement('canvas'), { width: this.canvas.width, height: this.canvas.height });
		copy.getContext('2d')?.drawImage(this.canvas, 0, 0);
		return copy;
	}

	/** Lets the graphics card go. The canvas is of no more use after it. */
	stop() {
		if (this.over) return;
		const still = this.still();
		this.leave();
		this.wishes.onstopped(still);
	}

	private end(trouble: Trouble) {
		if (this.over) return;
		this.leave();
		this.wishes.ontrouble(trouble);
	}

	/** The reason goes to the console, for whoever wonders about a shader that runs elsewhere. */
	private heavy(because: string) {
		if (!this.over) console.warn(`[shader] let go at ${this.canvas.width} pixels: ${because}`);
		this.end({ why: 'heavy' });
	}

	/** The card is gone. Over something that took long it was ours; otherwise nobody here had anything to do with it. */
	private taken(because: string) {
		// Up to the last look and not up to now: a computer that slept did not look, and its clock went on.
		const busy = !this.program || this.fence ? this.missed - this.given : 0;
		if (this.slow || busy > AT_ONCE * patience()) return this.heavy(because);
		if (!this.over) console.warn(`[shader] taken away at ${this.canvas.width} pixels`);
		this.end({ why: 'taken' });
	}

	private leave() {
		this.over = true;
		this.moving = false;
		clearTimeout(this.timer);
		clearTimeout(this.again);
		if (playing === this) playing = null;
		this.canvas.removeEventListener('webglcontextlost', this.lost);
		this.gl?.getExtension('WEBGL_lose_context')?.loseContext();
		this.gl = null;
		this.program = null;
		for (const picture of this.pictures.values()) if (typeof picture !== 'string') picture.close();
	}
}
