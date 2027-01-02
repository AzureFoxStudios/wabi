/** Godot's `shader_type canvas_item`: what it knows by itself, and what stands around the file's own functions. */
import { BEGIN, travelled, type World } from './godotWorld';

/** What Godot knows by itself. Each becomes `wabi_…`. */
const BUILT_IN = new Set(
	('TIME PI TAU E UV COLOR VERTEX TEXTURE TEXTURE_PIXEL_SIZE SCREEN_UV SCREEN_PIXEL_SIZE SCREEN_TEXTURE FRAGCOORD POINT_COORD POINT_SIZE NORMAL NORMAL_MAP NORMAL_MAP_DEPTH NORMAL_TEXTURE ' +
	'SPECULAR_SHININESS SPECULAR_SHININESS_TEXTURE SHADOW_VERTEX LIGHT_VERTEX REGION_RECT AT_LIGHT_PASS MODEL_MATRIX CANVAS_MATRIX SCREEN_MATRIX WORLD_MATRIX EXTRA_MATRIX VERTEX_ID INSTANCE_ID INSTANCE_CUSTOM CUSTOM0 CUSTOM1').split(' ')
);

const SHARED = `${BEGIN}uniform float wabi_TIME;
uniform vec2 wabi_size;
uniform vec2 wabi_TEXTURE_PIXEL_SIZE;
uniform sampler2D wabi_TEXTURE;
uniform sampler2D wabi_SCREEN_TEXTURE;
uniform sampler2D wabi_NORMAL_TEXTURE;
uniform sampler2D wabi_SPECULAR_SHININESS_TEXTURE;
vec2 wabi_UV;
vec4 wabi_COLOR;
vec2 wabi_VERTEX;
const bool wabi_AT_LIGHT_PASS = false;
`;
const FRAGMENT = `${SHARED}in vec2 wabi_to_UV;
in vec4 wabi_to_COLOR;
in vec2 wabi_to_VERTEX;
out vec4 wabi_out;
vec2 wabi_SCREEN_UV;
vec2 wabi_SCREEN_PIXEL_SIZE;
vec4 wabi_FRAGCOORD;
vec2 wabi_POINT_COORD;
vec3 wabi_NORMAL = vec3(0.0, 0.0, 1.0);
vec3 wabi_NORMAL_MAP;
float wabi_NORMAL_MAP_DEPTH = 1.0;
vec4 wabi_SPECULAR_SHININESS = vec4(1.0);
vec2 wabi_SHADOW_VERTEX;
vec3 wabi_LIGHT_VERTEX;
const vec4 wabi_REGION_RECT = vec4(0.0, 0.0, 1.0, 1.0);
`;
const VERTEX = `${SHARED}in vec2 wabi_corner;
uniform vec2 wabi_field;
uniform float wabi_room;
out vec2 wabi_to_UV;
out vec4 wabi_to_COLOR;
out vec2 wabi_to_VERTEX;
float wabi_POINT_SIZE = 1.0;
mat4 wabi_MODEL_MATRIX = mat4(1.0);
const mat4 wabi_CANVAS_MATRIX = mat4(1.0);
const mat4 wabi_SCREEN_MATRIX = mat4(1.0);
const vec4 wabi_INSTANCE_CUSTOM = vec4(0.0);
const vec4 wabi_CUSTOM0 = vec4(0.0);
const vec4 wabi_CUSTOM1 = vec4(0.0);
const int wabi_INSTANCE_ID = 0;
int wabi_VERTEX_ID;
`;

export const FLAT: World = {
	builtIn: BUILT_IN,
	vertexHead: VERTEX,
	fragmentHead: FRAGMENT,
	vertexMain: ({ has, varyings }) => `
void main() {
	wabi_UV = wabi_corner;
	wabi_COLOR = vec4(1.0);
	wabi_VERTEX = (wabi_corner - 0.5) * wabi_field;
	wabi_VERTEX_ID = gl_VertexID;
	${has('vertex') ? 'wabi_vertex();' : ''}
	wabi_to_UV = wabi_UV;
	wabi_to_COLOR = wabi_COLOR;
	wabi_to_VERTEX = wabi_VERTEX;
	${travelled(varyings, 'out')}
	vec2 place = (wabi_MODEL_MATRIX * vec4(wabi_VERTEX, 0.0, 1.0)).xy / (wabi_field * 0.5) * wabi_room;
	gl_PointSize = wabi_POINT_SIZE;
	gl_Position = vec4(place.x, -place.y, 0.0, 1.0);
}
`,
	fragmentMain: ({ has, varyings }) => `
void main() {
	wabi_UV = wabi_to_UV;
	wabi_VERTEX = wabi_to_VERTEX;
	wabi_POINT_COORD = wabi_UV;
	wabi_SCREEN_PIXEL_SIZE = 1.0 / wabi_size;
	wabi_FRAGCOORD = vec4(gl_FragCoord.x, wabi_size.y - gl_FragCoord.y, gl_FragCoord.zw);
	wabi_SCREEN_UV = wabi_FRAGCOORD.xy * wabi_SCREEN_PIXEL_SIZE;
	wabi_COLOR = wabi_to_COLOR * texture(wabi_TEXTURE, wabi_UV);
	${travelled(varyings, 'in')}
	${has('fragment') ? 'wabi_fragment();' : ''}
	wabi_out = wabi_COLOR;
}
`
};
