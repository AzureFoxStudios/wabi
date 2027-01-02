/** What the flat and the solid side of Godot's shaders have in common. */
export interface Varying { type: string; name: string; flat: boolean; array: string }
export interface Pieces {
	/** Whether the file has this function. */
	has: (name: string) => boolean;
	/** Whether the file names this anywhere. */
	uses: (name: string) => boolean;
	varyings: Varying[];
	/** Its `render_mode`s. */
	modes: ReadonlySet<string>;
}
export interface World {
	/** What Godot knows by itself there. Each becomes `wabi_…`. */
	builtIn: ReadonlySet<string>;
	vertexHead: string;
	fragmentHead: string;
	/** What runs the file's functions, behind everything that it says itself. */
	vertexMain: (pieces: Pieces) => string;
	fragmentMain: (pieces: Pieces) => string;
}

/** What the corners hand over to the surface, and where the surface takes it. */
export const travelled = (varyings: Varying[], way: 'in' | 'out'): string =>
	varyings.map(({ name }) => (way === 'out' ? `wabi_to_${name} = ${name};` : `${name} = wabi_to_${name};`)).join(' ');

/** Both programs begin with this. */
export const BEGIN = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler3D;
precision highp samplerCube;
precision highp sampler2DArray;
precision highp isampler2D;
precision highp isampler3D;
precision highp isamplerCube;
precision highp isampler2DArray;
precision highp usampler2D;
precision highp usampler3D;
precision highp usamplerCube;
precision highp usampler2DArray;
#define fma(a, b, c) ((a) * (b) + (c))
#define dFdxCoarse dFdx
#define dFdxFine dFdx
#define dFdyCoarse dFdy
#define dFdyFine dFdy
const float wabi_PI = 3.14159265358979;
const float wabi_TAU = 6.28318530717959;
const float wabi_E = 2.71828182845905;
`;
