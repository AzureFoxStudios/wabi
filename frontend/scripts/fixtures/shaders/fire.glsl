// A fire: noise that climbs, narrower and cooler towards its tip.
uniform float height;
uniform float wildness;
uniform vec3 flame_color = vec3(1.0, 0.42, 0.08);

float grain(vec2 p) { return fract(sin(dot(p, vec2(41.3, 289.1))) * 45758.55); }

float smoke(vec2 p) {
	vec2 cell = floor(p), in_cell = fract(p);
	in_cell *= in_cell * (3.0 - 2.0 * in_cell);
	return mix(mix(grain(cell), grain(cell + vec2(1, 0)), in_cell.x), mix(grain(cell + vec2(0, 1)), grain(cell + vec2(1, 1)), in_cell.x), in_cell.y);
}

float layers(vec2 p) {
	float sum = 0.0, weight = 0.5;
	for (int n = 0; n < 5; n++) { sum += smoke(p) * weight; p = p * 2.03 + 7.1; weight *= 0.5; }
	return sum;
}

void mainImage(out vec4 color, in vec2 pixel) {
	vec2 at = (pixel - vec2(0.5 * iResolution.x, 0.0)) / iResolution.y;
	float climb = iTime * 1.6;
	float sway = (layers(vec2(at.x * 3.0, at.y * 2.0 - climb)) - 0.5) * (0.35 + wildness) * at.y;
	float body = layers(vec2(at.x * 4.0 + sway * 4.0, at.y * 3.0 - climb * 1.5));
	float shape = 1.0 - abs(at.x + sway) * (2.4 + at.y * 3.0) - at.y / (0.45 + height);
	float heat = clamp(shape * 1.5 + body - 0.45, 0.0, 1.0);
	color = vec4(flame_color * heat * 1.9 + vec3(1.0, 0.85, 0.5) * pow(heat, 4.0), 1.0);
}
