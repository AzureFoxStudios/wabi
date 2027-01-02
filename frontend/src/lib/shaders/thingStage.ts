/** A thing in front of a camera that can be turned around it. The shader player draws on it, or puts its painted picture on it. */
import { BEGIN } from './godotWorld';
import type { Solid } from './plan';
import type { Mesh } from './things';

/** Where somebody looks from: around, up and down, and how near. */
export interface Look { around: number; above: number; near: number }
export const firstLook = (lying: boolean): Look => ({ around: lying ? 0.45 : 0.5, above: lying ? 0.62 : 0.3, near: 1 });
export const turnedLook = (look: Look, right: number, down: number): Look => ({ ...look, around: look.around - right, above: Math.max(-1.5, Math.min(1.5, look.above + down)) });
export const nearedLook = (look: Look, by: number): Look => ({ ...look, near: Math.max(0.4, Math.min(3, look.near * by)) });

/** The names of what each corner carries, in the order of their places. */
export const CORNER_NAMES = ['wabi_corner', 'wabi_at_normal', 'wabi_at_tangent', 'wabi_at_uv', 'wabi_at_uv2', 'wabi_at_color'];
const OPEN = Math.tan((40 / 2) * (Math.PI / 180));

const QUAD = `${BEGIN}in vec2 wabi_corner; out vec2 at; void main() { at = wabi_corner; gl_Position = vec4(wabi_corner.x * 2.0 - 1.0, 1.0 - wabi_corner.y * 2.0, 0.0, 1.0); }`;
const BACKDROP = `${BEGIN}in vec2 at; out vec4 wabi_out; uniform sampler2D painted;
void main() { vec3 c = texture(painted, at).rgb; wabi_out = vec4(mix(1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, c * 12.92, lessThanEqual(c, vec3(0.0031308))), 1.0); }`;
const LAID = `${BEGIN}in vec3 wabi_corner; in vec3 wabi_at_normal; in vec2 wabi_at_uv; out vec3 looks; out vec2 at; uniform mat4 view; uniform mat4 projection;
void main() { looks = wabi_at_normal; at = wabi_at_uv; vec4 clip = projection * view * vec4(wabi_corner, 1.0); gl_Position = vec4(clip.x, -clip.y, clip.w - 2.0 * clip.z, clip.w); }`;
/** Some light from above, so that a shape is a shape; what the shader paints stays what it is. */
const LIT = `${BEGIN}in vec3 looks; in vec2 at; out vec4 wabi_out; uniform sampler2D painted; uniform vec3 ground;
void main() { vec4 c = texture(painted, vec2(at.x, 1.0 - at.y)); if (c.a < 0.02) discard; vec3 n = normalize(looks) * (gl_FrontFacing ? 1.0 : -1.0);
	wabi_out = vec4(mix(ground, c.rgb, c.a) * (0.62 + 0.4 * max(dot(n, normalize(vec3(0.45, 0.8, 0.6))), 0.0)), 1.0); }`;

export class ThingStage {
	look: Look;
	private shape: WebGLVertexArrayObject;
	private field: WebGLVertexArrayObject;
	private helpers = new Map<string, WebGLProgram>();

	constructor(private gl: WebGL2RenderingContext, private mesh: Mesh, look: Look, private ground: number[]) {
		this.look = look;
		const load = (at: number, size: number, values: Float32Array) => {
			gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
			gl.bufferData(gl.ARRAY_BUFFER, values, gl.STATIC_DRAW);
			gl.enableVertexAttribArray(at);
			gl.vertexAttribPointer(at, size, gl.FLOAT, false, 0, 0);
		};
		gl.bindVertexArray(this.shape = gl.createVertexArray()!);
		load(0, 3, mesh.position); load(1, 3, mesh.normal); load(2, 4, mesh.tangent); load(3, 2, mesh.uv);
		if (mesh.uv2) load(4, 2, mesh.uv2); else gl.vertexAttrib2f(4, 0, 0);
		if (mesh.color) load(5, 4, mesh.color); else gl.vertexAttrib4f(5, 1, 1, 1, 1);
		gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
		gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.index, gl.STATIC_DRAW);
		gl.bindVertexArray(this.field = gl.createVertexArray()!);
		load(0, 2, new Float32Array([0, 0, 0, 1, 1, 0, 1, 1]));
		gl.bindVertexArray(null);
	}

	/** Where everything stands, in columns, as Godot hands it to a shader. */
	matrices(shape: number): { view: number[]; back: number[]; projection: number[]; unprojected: number[] } {
		const { around, above, near: closer } = this.look, { middle, radius } = this.mesh;
		const far = (radius / Math.sin(Math.atan(OPEN * Math.min(1, shape)))) * 1.08 / closer;
		const z = [Math.sin(around) * Math.cos(above), Math.sin(above), Math.cos(around) * Math.cos(above)], x = [Math.cos(around), 0, -Math.sin(around)];
		const y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]], eye = middle.map((one, n) => one + z[n] * far);
		const dot = (a: number[]) => -(a[0] * eye[0] + a[1] * eye[1] + a[2] * eye[2]);
		// Room for what its corners do, in front of it and behind it.
		const least = Math.max(far * 0.02, far - radius * 3), most = far + radius * 12, a = least / (most - least), b = a * most, wide = 1 / (OPEN * shape), high = 1 / OPEN;
		return {
			view: [x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, dot(x), dot(y), dot(z), 1],
			back: [...x, 0, ...y, 0, ...z, 0, ...eye, 1],
			projection: [wide, 0, 0, 0, 0, -high, 0, 0, 0, 0, a, -1, 0, 0, b, 0],
			unprojected: [1 / wide, 0, 0, 0, 0, -1 / high, 0, 0, 0, 0, 0, 1 / b, 0, 0, -1, a / b]
		};
	}

	/** Everything behind it: the ground of the page, or the picture that the shader looks through to. */
	clear(behind: number | null) {
		const { gl } = this;
		gl.disable(gl.BLEND);
		gl.depthMask(true);
		gl.clearColor(this.ground[0], this.ground[1], this.ground[2], 1);
		gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
		if (behind === null) return;
		gl.disable(gl.DEPTH_TEST);
		gl.disable(gl.CULL_FACE);
		const program = this.helper('behind', QUAD, BACKDROP);
		gl.uniform1i(gl.getUniformLocation(program, 'painted'), behind);
		gl.bindVertexArray(this.field);
		gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
		gl.bindVertexArray(null);
	}

	/** With the program that is on, and laid over what is there as the file asks. */
	draw(solid: Solid) {
		const { gl } = this;
		if (solid.over) gl.disable(gl.DEPTH_TEST); else gl.enable(gl.DEPTH_TEST);
		gl.depthMask(solid.writes);
		if (solid.see) {
			gl.enable(gl.BLEND);
			gl.blendEquation(solid.mix === 'sub' ? gl.FUNC_REVERSE_SUBTRACT : gl.FUNC_ADD);
			const [from, to] = solid.mix === 'mul' ? [gl.DST_COLOR, gl.ZERO] : solid.mix === 'ready' ? [gl.ONE, gl.ONE_MINUS_SRC_ALPHA] : [gl.SRC_ALPHA, solid.mix === 'mix' ? gl.ONE_MINUS_SRC_ALPHA : gl.ONE];
			gl.blendFuncSeparate(from, to, gl.ZERO, gl.ONE);
		} else gl.disable(gl.BLEND);
		gl.bindVertexArray(this.shape);
		const all = (without: number | null) => {
			if (without === null) gl.disable(gl.CULL_FACE); else { gl.enable(gl.CULL_FACE); gl.cullFace(without); }
			gl.drawElements(gl.TRIANGLES, this.mesh.index.length, gl.UNSIGNED_INT, 0);
		};
		// Where both sides show and one shines through the other, the far one comes first.
		if (solid.cull === 'none' && solid.see) { all(gl.FRONT); all(gl.BACK); }
		else all(solid.cull === 'none' ? null : solid.cull === 'front' ? gl.FRONT : gl.BACK);
		gl.bindVertexArray(null);
		gl.disable(gl.BLEND);
		gl.disable(gl.CULL_FACE);
		gl.disable(gl.DEPTH_TEST);
		gl.depthMask(true);
	}

	/** A painted picture on it, for the shaders that are made for a flat screen. */
	wear(unit: number, shape: number) {
		const { gl } = this, program = this.helper('laid', LAID, LIT), at = (name: string) => gl.getUniformLocation(program, name), { view, projection } = this.matrices(shape);
		gl.uniformMatrix4fv(at('view'), false, view);
		gl.uniformMatrix4fv(at('projection'), false, projection);
		gl.uniform3fv(at('ground'), this.ground.slice(0, 3));
		gl.uniform1i(at('painted'), unit);
		this.draw({ see: false, writes: true, mix: 'mix', cull: 'none', over: false });
	}

	private helper(name: string, vertex: string, fragment: string): WebGLProgram {
		const { gl } = this;
		let program = this.helpers.get(name);
		if (!program) {
			program = gl.createProgram()!;
			for (const [kind, text] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) { const one = gl.createShader(kind)!; gl.shaderSource(one, text); gl.compileShader(one); gl.attachShader(program, one); }
			CORNER_NAMES.forEach((one, at) => gl.bindAttribLocation(program!, at, one));
			gl.linkProgram(program);
			this.helpers.set(name, program);
		}
		gl.useProgram(program);
		return program;
	}
}
