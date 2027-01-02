/**
 * Godot's `shader_type spatial`, for things with a front and a back: what it knows by itself, and what stands
 * around the file's own functions. One sun and a plain sky light it, so it comes close to Godot and is not the
 * same: no shadows, nothing around it that could be mirrored, and nothing behind it to measure.
 *
 * As Godot has it, the near end of the depth is 1 and the far one 0, and the screen begins at the top. The
 * browser wants both the other way round, which happens where the corners are handed over.
 */
import { BEGIN, travelled, type Pieces, type World } from './godotWorld';

const BUILT_IN = new Set(
	('TIME PI TAU E VIEWPORT_SIZE EXPOSURE OUTPUT_IS_SRGB CLIP_SPACE_FAR IN_SHADOW_PASS VERTEX NORMAL TANGENT BINORMAL UV UV2 COLOR POINT_SIZE POINT_COORD POSITION VERTEX_ID INSTANCE_ID INSTANCE_CUSTOM CUSTOM0 CUSTOM1 CUSTOM2 CUSTOM3 ' +
	'MODEL_MATRIX MODEL_NORMAL_MATRIX VIEW_MATRIX INV_VIEW_MATRIX PROJECTION_MATRIX INV_PROJECTION_MATRIX MODELVIEW_MATRIX MODELVIEW_NORMAL_MATRIX WORLD_MATRIX CAMERA_MATRIX INV_CAMERA_MATRIX ' +
	'NODE_POSITION_WORLD NODE_POSITION_VIEW CAMERA_POSITION_WORLD CAMERA_DIRECTION_WORLD CAMERA_VISIBLE_LAYERS VIEW_INDEX VIEW_MONO_LEFT VIEW_RIGHT EYE_OFFSET IS_MULTIVIEW MAIN_CAM_INV_VIEW_MATRIX BONE_INDICES BONE_WEIGHTS Z_CLIP_SCALE ' +
	'FRAGCOORD FRONT_FACING VIEW SCREEN_UV SCREEN_TEXTURE DEPTH_TEXTURE NORMAL_ROUGHNESS_TEXTURE DEPTH NORMAL_MAP NORMAL_MAP_DEPTH NORMALMAP NORMALMAP_DEPTH BENT_NORMAL_MAP LIGHT_VERTEX ALBEDO ALPHA ALPHA_SCISSOR_THRESHOLD ALPHA_SCISSOR ALPHA_HASH_SCALE ALPHA_ANTIALIASING_EDGE ALPHA_TEXTURE_COORDINATE ' +
	'PREMUL_ALPHA_FACTOR METALLIC SPECULAR ROUGHNESS RIM RIM_TINT CLEARCOAT CLEARCOAT_GLOSS CLEARCOAT_ROUGHNESS ANISOTROPY ANISOTROPY_FLOW SSS_STRENGTH SSS_TRANSMITTANCE_COLOR SSS_TRANSMITTANCE_DEPTH SSS_TRANSMITTANCE_BOOST TRANSMISSION BACKLIGHT AO AO_LIGHT_AFFECT EMISSION FOG RADIANCE IRRADIANCE ' +
	'LIGHT LIGHT_COLOR LIGHT_IS_DIRECTIONAL LIGHT_IS_AREA ATTENUATION SHADOW_ATTENUATION DIFFUSE_LIGHT SPECULAR_LIGHT SPECULAR_AMOUNT').split(' ')
);

const SHARED = `${BEGIN}uniform float wabi_TIME;
uniform vec2 wabi_size;
uniform mat4 wabi_MODEL_MATRIX;
uniform mat4 wabi_VIEW_MATRIX;
uniform mat4 wabi_INV_VIEW_MATRIX;
uniform mat4 wabi_projection;
uniform mat4 wabi_INV_PROJECTION_MATRIX;
uniform sampler2D wabi_SCREEN_TEXTURE;
uniform sampler2D wabi_DEPTH_TEXTURE;
uniform sampler2D wabi_NORMAL_ROUGHNESS_TEXTURE;
#define wabi_VIEWPORT_SIZE wabi_size
#define wabi_MODEL_NORMAL_MATRIX mat3(wabi_MODEL_MATRIX)
#define wabi_WORLD_MATRIX wabi_MODEL_MATRIX
#define wabi_CAMERA_MATRIX wabi_INV_VIEW_MATRIX
#define wabi_INV_CAMERA_MATRIX wabi_VIEW_MATRIX
#define wabi_MAIN_CAM_INV_VIEW_MATRIX wabi_INV_VIEW_MATRIX
#define wabi_NODE_POSITION_WORLD wabi_MODEL_MATRIX[3].xyz
#define wabi_NODE_POSITION_VIEW (wabi_VIEW_MATRIX * wabi_MODEL_MATRIX[3]).xyz
#define wabi_CAMERA_POSITION_WORLD wabi_INV_VIEW_MATRIX[3].xyz
#define wabi_CAMERA_DIRECTION_WORLD wabi_INV_VIEW_MATRIX[2].xyz
const float wabi_EXPOSURE = 1.0;
const float wabi_CLIP_SPACE_FAR = 0.0;
const bool wabi_OUTPUT_IS_SRGB = false;
const bool wabi_IN_SHADOW_PASS = false;
const bool wabi_IS_MULTIVIEW = false;
const uint wabi_CAMERA_VISIBLE_LAYERS = 1u;
const int wabi_VIEW_INDEX = 0;
const int wabi_VIEW_MONO_LEFT = 0;
const int wabi_VIEW_RIGHT = 1;
const vec3 wabi_EYE_OFFSET = vec3(0.0);
mat4 wabi_PROJECTION_MATRIX;
vec3 wabi_VERTEX;
vec3 wabi_NORMAL;
vec3 wabi_TANGENT;
vec3 wabi_BINORMAL;
vec2 wabi_UV;
vec2 wabi_UV2;
vec4 wabi_COLOR;
float wabi_ROUGHNESS = 1.0;
float wabi_Z_CLIP_SCALE = 1.0;
`;
const VERTEX = `${SHARED}in vec3 wabi_corner;
in vec3 wabi_at_normal;
in vec4 wabi_at_tangent;
in vec2 wabi_at_uv;
in vec2 wabi_at_uv2;
in vec4 wabi_at_color;
out vec3 wabi_to_VERTEX;
out vec3 wabi_to_NORMAL;
out vec3 wabi_to_TANGENT;
out vec3 wabi_to_BINORMAL;
out vec2 wabi_to_UV;
out vec2 wabi_to_UV2;
out vec4 wabi_to_COLOR;
mat4 wabi_MODELVIEW_MATRIX;
mat3 wabi_MODELVIEW_NORMAL_MATRIX;
vec4 wabi_POSITION;
float wabi_POINT_SIZE = 1.0;
int wabi_VERTEX_ID;
const int wabi_INSTANCE_ID = 0;
const vec4 wabi_INSTANCE_CUSTOM = vec4(0.0);
const uvec4 wabi_BONE_INDICES = uvec4(0u);
const vec4 wabi_BONE_WEIGHTS = vec4(0.0);
const vec4 wabi_CUSTOM0 = vec4(0.0);
const vec4 wabi_CUSTOM1 = vec4(0.0);
const vec4 wabi_CUSTOM2 = vec4(0.0);
const vec4 wabi_CUSTOM3 = vec4(0.0);
`;
const FRAGMENT = `${SHARED}in vec3 wabi_to_VERTEX;
in vec3 wabi_to_NORMAL;
in vec3 wabi_to_TANGENT;
in vec3 wabi_to_BINORMAL;
in vec2 wabi_to_UV;
in vec2 wabi_to_UV2;
in vec4 wabi_to_COLOR;
out vec4 wabi_out;
#define wabi_NORMALMAP wabi_NORMAL_MAP
#define wabi_NORMALMAP_DEPTH wabi_NORMAL_MAP_DEPTH
#define wabi_ALPHA_SCISSOR wabi_ALPHA_SCISSOR_THRESHOLD
#define wabi_CLEARCOAT_GLOSS wabi_CLEARCOAT_ROUGHNESS
#define wabi_TRANSMISSION wabi_BACKLIGHT
vec4 wabi_FRAGCOORD;
bool wabi_FRONT_FACING;
vec3 wabi_VIEW;
vec2 wabi_SCREEN_UV;
vec2 wabi_POINT_COORD;
float wabi_DEPTH;
vec3 wabi_NORMAL_MAP = vec3(0.5, 0.5, 1.0);
float wabi_NORMAL_MAP_DEPTH = 1.0;
vec3 wabi_BENT_NORMAL_MAP;
vec3 wabi_LIGHT_VERTEX;
vec3 wabi_ALBEDO = vec3(1.0);
float wabi_ALPHA = 1.0;
float wabi_ALPHA_SCISSOR_THRESHOLD = 0.0;
float wabi_ALPHA_HASH_SCALE = 1.0;
float wabi_ALPHA_ANTIALIASING_EDGE = 0.0;
vec2 wabi_ALPHA_TEXTURE_COORDINATE;
float wabi_PREMUL_ALPHA_FACTOR = 1.0;
float wabi_METALLIC = 0.0;
float wabi_SPECULAR = 0.5;
float wabi_RIM = 0.0;
float wabi_RIM_TINT = 0.0;
float wabi_CLEARCOAT = 0.0;
float wabi_CLEARCOAT_ROUGHNESS = 0.0;
float wabi_ANISOTROPY = 0.0;
vec2 wabi_ANISOTROPY_FLOW = vec2(1.0, 0.0);
float wabi_SSS_STRENGTH = 0.0;
vec4 wabi_SSS_TRANSMITTANCE_COLOR = vec4(0.0);
float wabi_SSS_TRANSMITTANCE_DEPTH = 0.0;
float wabi_SSS_TRANSMITTANCE_BOOST = 0.0;
vec3 wabi_BACKLIGHT = vec3(0.0);
float wabi_AO = 1.0;
float wabi_AO_LIGHT_AFFECT = 0.0;
vec3 wabi_EMISSION = vec3(0.0);
vec4 wabi_FOG = vec4(0.0);
vec4 wabi_RADIANCE = vec4(0.0);
vec4 wabi_IRRADIANCE = vec4(0.0);
vec3 wabi_LIGHT;
vec3 wabi_LIGHT_COLOR;
const bool wabi_LIGHT_IS_DIRECTIONAL = true;
const bool wabi_LIGHT_IS_AREA = false;
const float wabi_ATTENUATION = 1.0;
const float wabi_SHADOW_ATTENUATION = 1.0;
vec3 wabi_DIFFUSE_LIGHT = vec3(0.0);
vec3 wabi_SPECULAR_LIGHT = vec3(0.0);
float wabi_SPECULAR_AMOUNT = 1.0;
/* A bright sky, a pale edge where it meets the ground, and a window to see in what shines. */
vec3 wabi_sky(vec3 way, float soft) {
	float up = smoothstep(-0.25 - soft, 0.25 + soft, way.y);
	vec3 sky = mix(vec3(0.16, 0.14, 0.13), mix(vec3(0.78, 0.8, 0.84), vec3(0.3, 0.42, 0.62), clamp(way.y, 0.0, 1.0)), up);
	float window = smoothstep(0.72 - soft * 0.6, 0.8 + soft * 0.4, dot(way, normalize(vec3(-0.6, 0.5, 0.65))));
	return sky + vec3(1.6, 1.5, 1.35) * window * (1.0 - soft * 0.8);
}
float wabi_shine(float facing, float half_way, float seen, float rough) {
	float a = rough * rough, a2 = a * a, d = half_way * half_way * (a2 - 1.0) + 1.0;
	float k = a * 0.5, g = (facing * (1.0 - k) + k) * (seen * (1.0 - k) + k);
	return facing * a2 / max(4.0 * wabi_PI * d * d * g, 1e-5);
}
`;

const vertexMain = ({ has, uses, modes, varyings }: Pieces): string => `
void main() {
	wabi_PROJECTION_MATRIX = wabi_projection;
	wabi_MODELVIEW_MATRIX = wabi_VIEW_MATRIX * wabi_MODEL_MATRIX;
	wabi_MODELVIEW_NORMAL_MATRIX = mat3(wabi_MODELVIEW_MATRIX);
	wabi_VERTEX = wabi_corner;
	wabi_NORMAL = wabi_at_normal;
	wabi_TANGENT = wabi_at_tangent.xyz;
	wabi_BINORMAL = cross(wabi_NORMAL, wabi_TANGENT) * wabi_at_tangent.w;
	wabi_UV = wabi_at_uv;
	wabi_UV2 = wabi_at_uv2;
	wabi_COLOR = wabi_at_color;
	wabi_VERTEX_ID = gl_VertexID;
	${modes.has('world_vertex_coords') ? 'wabi_VERTEX = (wabi_MODEL_MATRIX * vec4(wabi_VERTEX, 1.0)).xyz;' : ''}
	${has('vertex') ? 'wabi_vertex();' : ''}
	${modes.has('skip_vertex_transform') ? '' : modes.has('world_vertex_coords')
		? 'wabi_VERTEX = (wabi_VIEW_MATRIX * vec4(wabi_VERTEX, 1.0)).xyz; mat3 turned = mat3(wabi_VIEW_MATRIX);'
		: 'wabi_VERTEX = (wabi_MODELVIEW_MATRIX * vec4(wabi_VERTEX, 1.0)).xyz; mat3 turned = wabi_MODELVIEW_NORMAL_MATRIX;'}
	${modes.has('skip_vertex_transform') ? '' : 'wabi_NORMAL = turned * wabi_NORMAL; wabi_TANGENT = turned * wabi_TANGENT; wabi_BINORMAL = turned * wabi_BINORMAL;'}
	wabi_to_VERTEX = wabi_VERTEX;
	wabi_to_NORMAL = wabi_NORMAL;
	wabi_to_TANGENT = wabi_TANGENT;
	wabi_to_BINORMAL = wabi_BINORMAL;
	wabi_to_UV = wabi_UV;
	wabi_to_UV2 = wabi_UV2;
	wabi_to_COLOR = wabi_COLOR;
	${travelled(varyings, 'out')}
	vec4 clip = ${uses('POSITION') ? 'wabi_POSITION' : 'wabi_PROJECTION_MATRIX * vec4(wabi_VERTEX, 1.0)'};
	gl_PointSize = wabi_POINT_SIZE;
	gl_Position = vec4(clip.x, -clip.y, clip.w - 2.0 * clip.z, clip.w);
}
`;

const OWN_LIGHT = `	float facing = max(dot(normal, sun), 0.0), seen = max(dot(normal, wabi_VIEW), 1e-4);
	vec3 half_way = normalize(sun + wabi_VIEW);
	float shine = wabi_shine(facing, max(dot(normal, half_way), 0.0), seen, rough);
	float edge = pow(1.0 - max(dot(sun, half_way), 0.0), 5.0);
	wabi_DIFFUSE_LIGHT += wabi_LIGHT_COLOR / wabi_PI * (facing + wabi_BACKLIGHT * max(-dot(normal, sun), 0.0));
	wabi_DIFFUSE_LIGHT += wabi_LIGHT_COLOR / wabi_PI * wabi_RIM * pow(1.0 - seen, max(0.0, (1.0 - wabi_ROUGHNESS) * 16.0)) * mix(vec3(1.0), wabi_ALBEDO, wabi_RIM_TINT);
	SHINE
`;

const fragmentMain = ({ has, uses, modes, varyings }: Pieces): string => {
	const plain = modes.has('unshaded') && !has('light'), mapped = uses('NORMAL_MAP') || uses('NORMALMAP');
	return `
void main() {
	wabi_PROJECTION_MATRIX = wabi_projection;
	wabi_FRONT_FACING = gl_FrontFacing;
	float side = gl_FrontFacing ? 1.0 : -1.0;
	wabi_VERTEX = wabi_to_VERTEX;
	wabi_LIGHT_VERTEX = wabi_VERTEX;
	wabi_NORMAL = normalize(wabi_to_NORMAL) * side;
	wabi_TANGENT = normalize(wabi_to_TANGENT + vec3(1e-9));
	wabi_BINORMAL = normalize(wabi_to_BINORMAL + vec3(1e-9));
	wabi_VIEW = -normalize(wabi_VERTEX);
	wabi_UV = wabi_to_UV;
	wabi_UV2 = wabi_to_UV2;
	wabi_COLOR = wabi_to_COLOR;
	wabi_POINT_COORD = wabi_UV;
	wabi_FRAGCOORD = vec4(gl_FragCoord.x, wabi_size.y - gl_FragCoord.y, 1.0 - gl_FragCoord.z, gl_FragCoord.w);
	wabi_SCREEN_UV = wabi_FRAGCOORD.xy / wabi_size;
	wabi_DEPTH = wabi_FRAGCOORD.z;
	${travelled(varyings, 'in')}
	${has('fragment') ? 'wabi_fragment();' : ''}
	if (wabi_ALPHA < wabi_ALPHA_SCISSOR_THRESHOLD) discard;
	${uses('DEPTH') ? 'gl_FragDepth = clamp(1.0 - wabi_DEPTH, 0.0, 1.0);' : ''}
	vec3 normal = normalize(wabi_NORMAL);
	${mapped ? `vec3 bump = vec3(wabi_NORMAL_MAP.xy * 2.0 - 1.0, 0.0);
	bump.z = sqrt(max(0.0, 1.0 - dot(bump.xy, bump.xy)));
	normal = normalize(mix(normal, wabi_TANGENT * bump.x + wabi_BINORMAL * bump.y + normal * bump.z, wabi_NORMAL_MAP_DEPTH));` : ''}
	${plain ? 'vec3 color = wabi_ALBEDO + wabi_EMISSION;' : `wabi_NORMAL = normal;
	float rough = clamp(wabi_ROUGHNESS, 0.05, 1.0), metal = clamp(wabi_METALLIC, 0.0, 1.0);
	vec3 bare = mix(vec3(0.16 * wabi_SPECULAR * wabi_SPECULAR), wabi_ALBEDO, metal);
	vec3 sun = normalize(mat3(wabi_VIEW_MATRIX) * vec3(0.45, 0.8, 0.6));
	wabi_LIGHT = sun;
	wabi_LIGHT_COLOR = vec3(1.0, 0.97, 0.92) * ${modes.has('unshaded') ? '0.0' : 'wabi_PI'};
${has('light') ? '	wabi_light();\n' : OWN_LIGHT.replace('SHINE', modes.has('specular_disabled') ? '' : 'wabi_SPECULAR_LIGHT += wabi_LIGHT_COLOR * shine * (bare + (1.0 - bare) * edge);')}
	vec3 up = mat3(wabi_INV_VIEW_MATRIX) * normal, mirrored = mat3(wabi_INV_VIEW_MATRIX) * reflect(-wabi_VIEW, normal);
	vec3 around = ${modes.has('ambient_light_disabled') ? 'vec3(0.0)' : 'wabi_sky(up, 1.0) * 0.55 * wabi_AO'};
	around = mix(around, wabi_IRRADIANCE.rgb, wabi_IRRADIANCE.a);
	float dim = 1.0 - max(dot(normal, wabi_VIEW), 0.0);
	vec3 glance = ${modes.has('ambient_light_disabled') || modes.has('specular_disabled') ? 'vec3(0.0)' : 'mix(wabi_sky(mirrored, rough), wabi_RADIANCE.rgb, wabi_RADIANCE.a) * (bare + (max(vec3(1.0 - rough), bare) - bare) * pow(dim, 5.0)) * wabi_AO'};
	float lit = mix(1.0, wabi_AO, wabi_AO_LIGHT_AFFECT);
	vec3 color = wabi_ALBEDO * (1.0 - metal) * (wabi_DIFFUSE_LIGHT * lit + around) + wabi_SPECULAR_LIGHT * lit + glance + wabi_EMISSION;`}
	color = mix(color, wabi_FOG.rgb, wabi_FOG.a);
	color = mix(1.055 * pow(max(color, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055, max(color, vec3(0.0)) * 12.92, lessThanEqual(color, vec3(0.0031308)));
	wabi_out = vec4(color, ${uses('ALPHA') ? 'clamp(wabi_ALPHA, 0.0, 1.0)' : '1.0'});
}
`;
};

export const SOLID: World = { builtIn: BUILT_IN, vertexHead: VERTEX, fragmentHead: FRAGMENT, vertexMain, fragmentMain };
