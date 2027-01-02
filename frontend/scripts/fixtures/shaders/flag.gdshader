shader_type canvas_item;
// A picture that hangs in the wind. It is held on the left and swings more the further out it is.

uniform float wind : hint_range(0.0, 2.0, 0.01) = 0.9;
uniform float folds : hint_range(1.0, 8.0, 0.1) = 2.5;
uniform float speed : hint_range(0.0, 10.0, 0.1) = 4.0;
uniform bool shaded = true;

varying float fold;

void vertex() {
	float out_here = UV.x;
	fold = sin(UV.x * folds * PI - TIME * speed + UV.y * 1.5) * out_here * wind;
	VERTEX.y += fold * 26.0 * (1.0 / TEXTURE_PIXEL_SIZE.y) / 256.0;
	VERTEX.x -= abs(fold) * 10.0;
}

void fragment() {
	vec4 cloth = texture(TEXTURE, UV);
	if (shaded) {
		cloth.rgb *= 1.0 + 0.28 * fold;
	}
	COLOR = cloth;
}
