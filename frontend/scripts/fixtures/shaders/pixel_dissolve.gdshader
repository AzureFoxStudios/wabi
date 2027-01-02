shader_type canvas_item;
// Falls apart into squares with glowing edges, and comes back.

uniform float gone : hint_range(0.0, 1.0, 0.01) = 0.45;
uniform bool by_itself = true;
uniform int squares : hint_range(8, 128) = 40;
uniform float edge : hint_range(0.0, 0.3, 0.005) = 0.08;
uniform vec4 glow : source_color = vec4(1.0, 0.48, 0.12, 1.0);
uniform sampler2D noise : repeat_enable, filter_nearest;

void fragment() {
	float amount = by_itself ? 0.5 - 0.6 * cos(TIME * 0.9) : gone;
	vec2 square = floor(UV * float(squares)) / float(squares);
	float order = texture(noise, square).r;
	vec4 picture = texture(TEXTURE, UV);
	float left = order - amount;
	float burning = 1.0 - smoothstep(0.0, edge, left);
	picture.rgb = mix(picture.rgb, glow.rgb * 1.3, burning);
	picture.a *= step(0.0, left);
	COLOR = picture;
}
