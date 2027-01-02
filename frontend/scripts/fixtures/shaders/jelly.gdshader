shader_type spatial;
// Something soft that never quite sits still, with a bright rim.

uniform vec4 inside : source_color = vec4(0.93, 0.28, 0.42, 1.0);
uniform vec4 rim : source_color = vec4(1.0, 0.78, 0.35, 1.0);
uniform float wobble : hint_range(0.0, 0.3, 0.005) = 0.09;
uniform float waves : hint_range(1.0, 14.0, 0.5) = 7.0;
uniform float speed : hint_range(0.0, 4.0, 0.05) = 1.4;
uniform float rough : hint_range(0.0, 1.0, 0.01) = 0.22;
uniform float metal : hint_range(0.0, 1.0, 0.01) = 0.0;
uniform float glow : hint_range(0.0, 2.0, 0.05) = 0.7;

varying float raised;

float height(vec3 at) {
	float time = TIME * speed;
	return sin(at.x * waves + time) * sin(at.y * waves * 0.8 + time * 1.3) * sin(at.z * waves * 1.1 - time * 0.7);
}

void vertex() {
	raised = height(VERTEX);
	// Where the surface leans, from two places close by.
	vec3 side = BINORMAL * 0.01, along = TANGENT * 0.01;
	float u = (height(VERTEX + along) - raised) / 0.01;
	float v = (height(VERTEX + side) - raised) / 0.01;
	NORMAL = normalize(NORMAL - (TANGENT * u + BINORMAL * v) * wobble);
	VERTEX += NORMAL * raised * wobble;
}

void fragment() {
	float edge = pow(1.0 - clamp(dot(NORMAL, VIEW), 0.0, 1.0), 2.5);
	ALBEDO = mix(inside.rgb, rim.rgb, smoothstep(-0.2, 0.9, raised));
	ROUGHNESS = rough;
	METALLIC = metal;
	EMISSION = rim.rgb * edge * glow;
}
