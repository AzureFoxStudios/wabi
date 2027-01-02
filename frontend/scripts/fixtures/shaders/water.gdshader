shader_type canvas_item;
// Water seen from above: two layers of ripples, and light where they meet.

uniform vec4 deep : source_color = vec4(0.02, 0.17, 0.30, 1.0);
uniform vec4 shallow : source_color = vec4(0.10, 0.62, 0.66, 1.0);
uniform float speed : hint_range(0.0, 3.0, 0.05) = 0.8;
uniform float ripples : hint_range(1.0, 12.0, 0.1) = 4.5;
uniform float sparkle : hint_range(0.0, 1.0, 0.01) = 0.65;
uniform vec2 stream = vec2(0.35, 0.15);

vec2 spot(vec2 cell) {
	vec2 mixed = vec2(dot(cell, vec2(127.1, 311.7)), dot(cell, vec2(269.5, 183.3)));
	return fract(sin(mixed) * 43758.5453);
}

// How far it is to the nearest wandering point.
float cells(vec2 at, float time) {
	vec2 cell = floor(at), inside = fract(at);
	float nearest = 1.0;
	for (int y = -1; y <= 1; y++) {
		for (int x = -1; x <= 1; x++) {
			vec2 beside = vec2(float(x), float(y));
			vec2 point = 0.5 + 0.5 * sin(time + TAU * spot(cell + beside));
			nearest = min(nearest, length(beside + point - inside));
		}
	}
	return nearest;
}

void fragment() {
	float time = TIME * speed;
	vec2 at = UV * ripples + stream * time;
	at += 0.12 * vec2(sin(at.y * 2.0 + time), cos(at.x * 2.0 - time));
	float near = cells(at, time), far = cells(at * 1.7 - stream * time, time * 1.3);
	float light = pow(near, 3.0) + 0.5 * pow(far, 3.0);
	vec3 water = mix(deep.rgb, shallow.rgb, smoothstep(0.05, 0.9, near * 0.7 + far * 0.3));
	COLOR = vec4(water + light * sparkle, 1.0);
}
