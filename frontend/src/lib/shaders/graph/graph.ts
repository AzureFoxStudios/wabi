/** A graph as it is drawn: boxes with a place, their ports, and the wires between them. */
export type Kind = 'bool' | 'int' | 'uint' | 'float' | 'vec2' | 'vec3' | 'vec4' | 'mat4' | 'sampler2D' | 'sampler2DArray' | 'sampler3D' | 'samplerCube';
/** `stands`: what it is without a wire. */
export interface Port { name: string; kind: Kind | null; stands?: string }
export interface GraphNode {
	id: string;
	title: string;
	/** What it is in Godot, where the title says something else. */
	sort: string;
	at: [number, number];
	ins: Port[];
	outs: Port[];
	/** What it holds: a number, a colour, the name of something. */
	holds?: string;
	color?: string;
	/** The name of what can be turned here. */
	knob?: string;
	/** Lines that somebody wrote in it. */
	words?: string;
	/** It gives what the shader paints. */
	end?: boolean;
	/** Wabi can't play this one. */
	strange?: boolean;
}
export interface Wire { from: string; out: number; to: string; into: number }
export interface Frame { title: string; at: [number, number]; size: [number, number]; tint?: string }
export interface GraphPart { name: string; nodes: GraphNode[]; wires: Wire[]; frames: Frame[] }
export interface Graph {
	/** `fragment` first, where the picture is made. */
	parts: GraphPart[];
}
/** The box that a line of the written shader comes from. */
export type Lines = { from: number; id: string; title: string }[];
