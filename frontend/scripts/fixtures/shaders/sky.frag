#ifdef GL_ES
precision mediump float;
#endif
// An evening sky that rolls by, over hills.
uniform vec2 u_resolution;
uniform vec2 u_mouse;
uniform float u_time;
uniform float clouds;
uniform float dusk;

float dots(vec2 p) { return fract(sin(dot(p, vec2(12.99, 78.23))) * 43758.5); }
float soft(vec2 p) {
	vec2 i = floor(p), f = fract(p);
	f = f * f * (3.0 - 2.0 * f);
	return mix(mix(dots(i), dots(i + vec2(1.0, 0.0)), f.x), mix(dots(i + vec2(0.0, 1.0)), dots(i + vec2(1.0, 1.0)), f.x), f.y);
}
float puffs(vec2 p) {
	float all = 0.0, much = 0.5;
	for (int n = 0; n < 5; n++) { all += soft(p) * much; p *= 2.1; much *= 0.5; }
	return all;
}

void main() {
	vec2 st = gl_FragCoord.xy / u_resolution.xy;
	float wide = u_resolution.x / u_resolution.y;
	vec3 color = mix(vec3(0.98, 0.62, 0.40), mix(vec3(0.28, 0.55, 0.85), vec3(0.10, 0.10, 0.32), dusk), smoothstep(0.1, 0.95, st.y));
	float cover = puffs(vec2(st.x * wide * 2.0 + u_time * 0.12, st.y * 4.0 - u_time * 0.01));
	color = mix(color, vec3(1.0, 0.90, 0.84), smoothstep(0.75 - clouds * 0.5, 0.95, cover + st.y * 0.15));
	for (int n = 0; n < 3; n++) {
		float near = float(n);
		float hill = 0.28 - near * 0.08 + 0.07 * sin(st.x * (3.0 + near) * wide + u_time * (0.05 + near * 0.06) + near * 2.0);
		color = mix(color, mix(vec3(0.32, 0.27, 0.46), vec3(0.06, 0.10, 0.17), near / 2.0), smoothstep(0.004, 0.0, st.y - hill));
	}
	gl_FragColor = vec4(color, 1.0);
}
