shader_type spatial;
render_mode cull_disabled;
// A pond for a flat plane: long waves in its corners, small ones from a picture of bumps.

uniform vec4 deep : source_color = vec4(0.01, 0.12, 0.2, 1.0);
uniform vec4 shallow : source_color = vec4(0.05, 0.5, 0.48, 1.0);
uniform float height : hint_range(0.0, 0.3, 0.005) = 0.07;
uniform float length_of_waves : hint_range(0.2, 3.0, 0.05) = 1.1;
uniform float speed : hint_range(0.0, 3.0, 0.05) = 0.8;
uniform float ripples : hint_range(0.0, 2.0, 0.05) = 0.7;
uniform sampler2D bumps : repeat_enable, filter_linear_mipmap;

varying vec3 place;

float wave(vec2 at) {
	float k = TAU / length_of_waves, time = TIME * speed;
	return sin(dot(at, vec2(0.8, 0.6)) * k + time * 2.0) * 0.6 + sin(dot(at, vec2(-0.3, 0.95)) * k * 1.7 + time * 2.7) * 0.4;
}

void vertex() {
	float here = wave(VERTEX.xz);
	float right = wave(VERTEX.xz + vec2(0.01, 0.0)), down = wave(VERTEX.xz + vec2(0.0, 0.01));
	VERTEX.y += here * height;
	NORMAL = normalize(vec3((here - right) * height / 0.01, 1.0, (here - down) * height / 0.01));
	place = vec3(VERTEX.x, here, VERTEX.z);
}

void fragment() {
	vec2 at = place.xz * 0.7, drift = vec2(0.03, 0.02) * TIME * speed;
	float middle = texture(bumps, at + drift).r + texture(bumps, at * 1.7 - drift).r;
	float right = texture(bumps, at + drift + vec2(0.03, 0.0)).r + texture(bumps, at * 1.7 - drift + vec2(0.03, 0.0)).r;
	float down = texture(bumps, at + drift + vec2(0.0, 0.03)).r + texture(bumps, at * 1.7 - drift + vec2(0.0, 0.03)).r;
	NORMAL_MAP = vec3(clamp(0.5 + vec2(middle - right, down - middle) * 0.7, 0.0, 1.0), 1.0);
	NORMAL_MAP_DEPTH = ripples;
	ALBEDO = mix(deep.rgb, shallow.rgb, clamp(place.y * 0.5 + 0.5, 0.0, 1.0));
	ROUGHNESS = 0.08;
	SPECULAR = 0.6;
}
