/**
 * How the picture of each look moves.
 *
 * A look's scenery is one still picture (styles/looks/art). LookScene.svelte draws that same picture
 * through a small shader, and the lines below say what stirs in it: a branch, the river, the big wheel.
 * They only bend, turn or dim what is painted, so nothing extra is downloaded and nothing gets brighter
 * than the picture's own lightest tone, which is what text contrast is checked against.
 *
 * Inside a snippet, positions are in the picture's own pixels (1920 × 1200, y down), the same numbers
 * scripts/look-art/<look>.js draws with:
 *   p  this point      t  seconds      o  the still color here      c  the color to show
 *
 * Keep it slow. If somebody notices the movement while reading, it is too much.
 */
import type { LookCharacter } from '../theme/themeTypes';

/** Joker and Matrix are missing on purpose: there the moving background is the picture. */
export const SCENE_MOTION: Partial<Record<LookCharacter, string>> = {
	// Clouds pull and drift past the sun, the big bubbles ride along whole; a breeze runs through the grass.
	aero: `
		vec2 q = whole(whole(whole(p, vec2(1651., 360.), 98.), vec2(106., 672.), 84.), vec2(1805., 600.), 70.);
		float sky = (1. - smoothstep(740., 850., q.y)) * (1. - near(q, vec2(250., 117.), 300., 140.));
		vec2 air = vec2(noise(q * .0022 + vec2(-t * .055, 0.)) - .5, (noise(q * .003 + vec2(4., t * .03)) - .5) * .3) * 130. * sky;
		float grass = smoothstep(930., 1090., p.y);
		air.x += (sin(t * 1.2 + p.x * .011) + .5 * sin(t * 2.1 + p.x * .03)) * 6. * grass;
		c = pic(p + air);`,
	// Only the shadows of the branches move, each from where it enters; the sun on the wall stays.
	light: `
		vec2 sway = limb(p, vec2(-10., 160.), vec2(425., 420.), sin(t * .55)) + limb(p, vec2(1190., -20.), vec2(1290., 390.), sin(t * .5 + 1.))
			+ limb(p, vec2(1930., 310.), vec2(1300., 400.), sin(t * .46 + 2.)) + limb(p, vec2(1930., 960.), vec2(1450., 700.), sin(t * .52 + 3.))
			+ limb(p, vec2(-10., 625.), vec2(390., 640.), sin(t * .7 + .6)) + limb(p, vec2(1930., 100.), vec2(1430., 350.), sin(t * .64 + 1.8))
			+ limb(p, vec2(-10., 1000.), vec2(350., 810.), sin(t * .74 + 2.7)) + limb(p, vec2(1930., 700.), vec2(1520., 590.), sin(t * .68 + 4.));
		c = pic(p + sway * 15.) * (.985 + .015 * sin(t * .23));`,
	// The two discs of the atlas turn against each other over the Milky Way, which stays, and the stars twinkle.
	// What turns in from outside the sheet is taken from an empty part of the same disc.
	dark: `
		vec2 a = vec2(1670.4, 528.), b = vec2(76.8, 1032.), q = turn(p, a, .34 * sin(t * .07)), r = turn(p, b, -.4 * sin(t * .06));
		if (q.x > 1919.) q = 2. * a - q;
		if (r.x < 1.) r = 2. * b - r;
		if (r.y > 1199.) r = b + vec2(r.y - b.y, b.x - r.x);
		float right = near(p, a, 463., 5.), left = near(p, b, 363., 5.);
		if (right + left > 0.) {
			if (left > right) q = r;
			c = mix(c, ground(p) + pic(q) - ground(q), max(left, right));
		}
		c *= 1. - .4 * smoothstep(.3, .75, lum(c)) * (.5 + .5 * sin(t * 1.4 + p.x * .021 + p.y * .033));
		c *= .9 + .2 * noise(p * .0028 + vec2(t * .05, 0.));`,
	// Water over the chart, and a sweep that goes round. The picture has its own sweep, taken out first.
	blue: `
		vec2 q = p + vec2(sin(t * .7 + p.y * .014), cos(t * .55 + p.x * .011)) * 3.5;
		c = pic(q);
		float shade = mix(.1, .55, q.y / 1200.);
		vec3 ray = vec3(.235, .863, 1.) * (1. - shade) + vec3(.005, .03, .07) * shade;
		for (int i = 0; i < 2; i++) {
			vec2 at = i == 0 ? vec2(1670.4, 756.) : vec2(57.6, 360.);
			float r = i == 0 ? 290. : 220., still = sweep(q - at, 0.) * near(q, at, r, 2.), live = sweep(p - at, t * .5 + float(i) * 2.4) * near(p, at, r, 2.);
			c = (c - ray * still) / (1. - still);
			c = mix(c, ray, live);
		}`,
	// Mist goes through the trees, and the tops give a little.
	forest: `
		c = pic(p + vec2(sin(t * .65 + p.x * .006) * 6. * (1. - smoothstep(420., 1150., p.y)), 0.));
		float mist = noise(vec2(p.x * .0030 - t * .07, p.y * .0075)) * noise(vec2(p.x * .0013 + t * .035, p.y * .0045 + 7.));
		c = mix(c, vec3(.60, .77, .61), mist * .95 * smoothstep(420., 640., p.y) * (1. - smoothstep(780., 1080., p.y)));`,
	// The fire breathes under the crust; the crust stays.
	ember: `
		c = pic(p + vec2(sin(p.y * .028 - t * 1.9) * 1.8, 0.));
		float glow = .38 + 1.05 * smoothstep(.15, .85, .62 * noise(p * .0042 + vec2(t * .05, t * .13)) + .38 * noise(p * .012 + vec2(-t * .11, t * .24)));
		c *= mix(1., glow, smoothstep(.04, .3, c.r - c.b));`,
	// Both branches ride the wind from where they enter the picture.
	sakura: `
		float left = min(p.x / 380., 1.) * (1. - smoothstep(420., 640., p.x));
		float right = min((1920. - p.x) / 520., 1.) * smoothstep(1000., 1240., p.x) * (1. - near(p, vec2(1594., 360.), 190., 80.));
		float wind = sin(t * .75 + p.y * .004) + .45 * sin(t * 1.7 + p.x * .009);
		c = pic(p + vec2(.45, 1.) * wind * 10. * (left + right) * (1. - smoothstep(790., 900., p.y)));`,
	// The planet turns under its ring, slowest at its edge as a ball does; the gas behind it hardly moves.
	space: `
		vec2 body = vec2(1651.2, 720.), home = vec2(-120., 1530.), q = turn(p, body, .36) - body, d = (p - body) / 170.;
		float gas = (1. - near(p, body, 470., 60.)) * (1. - near(p, home, 760., 60.));
		c = pic(p + vec2(noise(p * .0026 + vec2(t * .035, 0.)) - .5, noise(p * .0026 + vec2(8., t * .03)) - .5) * 52. * gas);
		c = mix(c, stream(p, vec2(.936, -.352) * 58. * sqrt(max(0., 1. - dot(d, d))), t / 18.), near(p, body, 168., 5.) * (1. - smoothstep(34., 38., q.y) * (1. - smoothstep(104., 109., q.y))));
		c *= 1. - .45 * gas * smoothstep(.35, .8, lum(c)) * (.5 + .5 * sin(t * 1.3 + p.x * .017 + p.y * .023));`,
	// The sky goes round the tip of the tower, and somebody is home.
	spire: `
		vec2 tip = vec2(1660.8, 240.), q = (p - tip) * vec2(1., 1.15);
		float r = length(q), wall = 34. + 176. * pow(clamp((p.y - 240.) / 960., 0., 1.), .8);
		float sky = (1. - smoothstep(620., 760., p.y)) * smoothstep(330., 520., p.x) * (p.y < 176. ? 1. : smoothstep(wall, wall + 26., abs(p.x - tip.x)));
		float bend = .62 / (1. + r / 260.) * sky, f = fract(t / 16.), g = fract(t / 16. + .5);
		c = mix(pic(tip + turn(q, vec2(0.), bend * (f - .5)) / vec2(1., 1.15)), pic(tip + turn(q, vec2(0.), bend * (g - .5)) / vec2(1., 1.15)), abs(1. - 2. * f));
		c *= 1. - .55 * smoothstep(.12, .35, c.r - c.b) * step(1350., p.x) * noise(vec2(floor(p.y / 72.) * 3.7, t * 1.3));`,
	// The stars of the picture come forward too.
	warp: `
		vec2 ahead = vec2(960., 552.);
		float f = fract(t / 7.), g = fract(t / 7. + .5);
		c = mix(pic(ahead + (p - ahead) / (1. + .32 * f)), pic(ahead + (p - ahead) / (1. + .32 * g)), abs(1. - 2. * f));`,
	// Pressure moves the lines and cloud moves behind them. The bolt is a faint trace until, about every
	// fourteen seconds, the sky behind it lights up once and goes out slowly.
	storm: `
		vec2 q = whole(whole(p, vec2(152., 440.), 50.), vec2(1536., 915.), 50.);
		c = pic(p + vec2(noise(q * .0036 + vec2(t * .08, 0.)) - .5, noise(q * .0036 + vec2(9., t * .07)) - .5) * 24.);
		c *= .72 + .5 * noise(p * vec2(.0019, .0052) + vec2(-t * .09, t * .015));
		float beat = mod(t + 6., 14.), strike = smoothstep(0., .5, beat) * exp(-max(beat - .5, 0.) * .9);
		c = mix(c, min(c, vec3(.44, .47, .92)), near(p, vec2(1740., 400.), 420., 90.) * (1. - strike));
		c += vec3(.08, .09, .17) * strike * near(p, vec2(1740., 480.), 760., 700.);`,
	// A signal leaves every cell body and runs out along its threads.
	synapse: `
		c = pic(p + vec2(sin(t * .5 + p.y * .006), cos(t * .42 + p.x * .005)) * 4.);
		float d = min(min(min(distance(p, vec2(1653., 384.)), distance(p, vec2(143., 794.))), min(distance(p, vec2(1780., 938.)), distance(p, vec2(60., 217.)))), min(distance(p, vec2(858., 243.)), min(distance(p, vec2(651., 1085.)), distance(p, vec2(1382., 1128.)))));
		c = max(pow(c, vec3(1.95 - .95 * smoothstep(-.4, 1., sin(d * .017 - t * 1.2)))), min(c, vec3(.05, .10, .26)));`,
	// The cat stretches and sways, the tail flicks, the paw prints walk.
	longcat: `
		float up = clamp((1200. - p.y) / 1200., 0., 1.), cat = smoothstep(1490., 1610., p.x) * (1. - near(p, vec2(1458., 288.), 108., 14.));
		vec2 d = vec2(sin(t * .8) * 20. * pow(up, 1.3), sin(t * .55) * 13. * up) * cat;
		d.x += sin(t * 1.15) * 13. * near(p, vec2(1420., 970.), 190., 150.);
		d.y += sin(t * .4 + p.x * .004) * 7. * (1. - cat) * near(p, vec2(700., 560.), 900., 500.);
		c = pic(p + d);
		c *= 1. - .5 * (1. - smoothstep(1280., 1360., p.x)) * smoothstep(.45, .72, lum(c)) * (.5 + .5 * sin(p.x * .012 - t * 1.6));`,
	// The stones stay put while the velvet moves in folds, and the lamp wanders, so every facet lights up in
	// its own time. Shade is blue here, never gray.
	diamonds: `
		float gem = max(max(max(max(max(max(near(p, vec2(1680., 744.), 236., 2.), near(p, vec2(134.4, 1008.), 151., 2.)), near(p, vec2(1536., 192.), 75., 2.)), near(p, vec2(268.8, 672.), 53., 2.)), near(p, vec2(1843.2, 324.), 47., 2.)), near(p, vec2(960., 1152.), 97., 2.)), near(p, vec2(38.4, 360.), 63., 2.));
		float hold = max(max(max(max(max(max(near(p, vec2(1680., 744.), 468., 188.), near(p, vec2(134.4, 1008.), 315., 120.)), near(p, vec2(1536., 192.), 178., 59.)), near(p, vec2(268.8, 672.), 139., 42.)), near(p, vec2(1843.2, 324.), 128., 37.)), near(p, vec2(960., 1152.), 218., 77.)), near(p, vec2(38.4, 360.), 157., 50.));
		c = pic(p + vec2(noise(p * .003 + vec2(t * .06, 0.)) - .5, noise(p * .003 + vec2(5., t * .05)) - .5) * 60. * (1. - hold));
		c *= mix(vec3(1.), vec3(.42, .60, .80), gem * (1. - smoothstep(.55, .9, lum(o))) * (.5 + .5 * sin(t * .8 + p.x * .004 + dot(o, vec3(3.2, 5.2, 2.4)))));`,
	// A bare bulb swings a little over the wall, and loose paper stirs.
	grunge: `
		float paper = smoothstep(420., 520., p.y) * (1. - smoothstep(440., 560., p.x) * (1. - smoothstep(1260., 1360., p.x)));
		c = pic(p + vec2(noise(p * .006 + vec2(t * .3, 0.)) - .5, noise(p * .006 + vec2(6., t * .26)) - .5) * 11. * paper);
		float bulb = p.x / 1920. - .5 - .26 * sin(t * .5);
		c *= (.66 + .42 * exp(-bulb * bulb * 3.6)) * (1. - .05 * noise(vec2(t * 1.4, 2.)));`,
	// The pink plate wanders off register, the rays go round the sun and the printed waves roll. The two inks
	// are taken apart first, so a moved plate shows ink or paper and no third color. Rays stand every 15°,
	// so turning them by one step at most goes on for ever.
	riso: `
		vec2 sun = vec2(1695., 296.), dot_ = vec2(1805., 416.), q = p;
		float step_ = 6.2831853 / 24., a = mod(t * .022, step_), far = distance(p, sun);
		if (far > 262. && far < 352. && distance(p, dot_) > 158.) {
			q = turn(p, sun, a);
			if (q.x > 1919. || q.y < 1.) q = turn(p, sun, a - step_);
		}
		if (p.x > 1290. && p.y > 850.) q.y += 22. * (sin((p.x - 5.) / 62.) - sin((p.x - 5.) / 62. - t * .45));
		float blue = inks(pic(q)).y, pink = clamp(inks(pic(p + vec2(sin(t * .3), 1. - cos(t * .3)) * 5.)).x * 1.07 - .07, 0., 1.);
		c = vec3(.965, .937, .875) * mix(vec3(1.), vec3(1., .282, .690), pink) * mix(vec3(1.), vec3(.227, .310, .769), blue);`,
	// The river runs, and every krathong and lantern rides along whole. Thin cloud passes under the moon.
	krathong: `
		vec2 q = whole(whole(whole(whole(p, vec2(672., 860.), 24.), vec2(1210., 877.), 27.), vec2(384., 888.), 30.), vec2(1853., 905.), 34.);
		q = whole(whole(whole(whole(q, vec2(1517., 940.), 44.), vec2(182., 972.), 62.), vec2(960., 997.), 50.), vec2(1728., 1060.), 88.);
		q = whole(whole(whole(whole(q, vec2(86., 408.), 58.), vec2(1786., 528.), 58.), vec2(230., 204.), 50.), vec2(1152., 192.), 48.);
		float water = step(794., q.y), near_ = smoothstep(794., 1100., q.y), moon = near(p, vec2(1651., 240.), 170., 80.);
		vec2 d = vec2(sin(q.y * mix(.2, .07, near_) - t * 1.5) * (2. + 8. * near_), (sin(t * .95 + q.x * .0065) + .4 * sin(t * 1.6 + q.x * .017)) * (1. + 6. * near_)) * water;
		d += vec2(noise(q * vec2(.0022, .006) + vec2(t * .05, 0.)) - .5, (noise(q * .004 + vec2(3., t * .05)) - .5) * .35) * 70. * smoothstep(40., 160., q.y) * (1. - smoothstep(520., 640., q.y)) * (1. - moon);
		c = pic(p + d);
		c *= 1. - .3 * smoothstep(.15, .4, c.r - c.b) * noise(vec2(floor(p.x / 60.) * 2.3, t * 1.5)) * (1. - moon);`,
	// Cloth on a line: long folds go through it, lit from one side.
	khaoma: `
		float a = p.y * .0072 + t * .42 + sin(p.x * .003) * .8, b = p.x * .0058 + t * .34;
		c = pic(p + vec2(sin(a) * 9. + sin(p.y * .019 - t * .7) * 2., sin(b) * 10.));
		c *= .93 + .07 * cos(a) * cos(b);`,
	// Both wheels go round with their cabins hanging level, the bulbs chase, the tubes hum.
	nganwat: `
		c = wheel(c, p, vec2(1641.6, 528.), 262., 14., t * .06);
		c = wheel(c, p, vec2(633.6, 840.), 108., 10., -t * .085);
		c *= 1. - .55 * (1. - smoothstep(330., 440., p.y)) * smoothstep(.16, .4, lum(c)) * (.5 + .5 * sin(p.x * .05 - t * 1.8)) * step(p.x, 1370.);
		c *= 1. - .3 * smoothstep(1060., 1100., p.y) * (.5 + .5 * sin(p.x * .016 - t * 1.4));`
};

export const SCENE_VERTEX = `
attribute vec2 a_position;
void main() { gl_Position = vec4(a_position, 0., 1.); }`;

export function sceneFragment(motion: string): string {
	return `
precision highp float;
uniform sampler2D u_picture;
/* canvas size; where the picture starts on it and how large it is there; one repeat of a woven picture */
uniform vec2 u_size, u_start;
uniform float u_scale, u_tile;
uniform float u_time, u_ease;
/* luminance of the picture's darkest and lightest tone */
uniform vec2 u_tones;

vec3 pic(vec2 p) { return texture2D(u_picture, u_tile > 0. ? fract(p / u_tile) : p / vec2(1920., 1200.)).rgb; }
float lum(vec3 c) { return dot(pow(c, vec3(2.2)), vec3(.2126, .7152, .0722)); }
/* what lies under fine lines and small stars: the darkest color on a circle around this point */
vec3 ground(vec2 p) {
	return min(min(min(pic(p + vec2(27., 0.)), pic(p - vec2(27., 0.))), min(pic(p + vec2(0., 27.)), pic(p - vec2(0., 27.)))), min(min(pic(p + vec2(19.)), pic(p - vec2(19.))), min(pic(p + vec2(19., -19.)), pic(p - vec2(19., -19.)))));
}
float near(vec2 p, vec2 at, float r, float soft) { return 1. - smoothstep(r - soft, r, distance(p, at)); }
vec2 turn(vec2 p, vec2 at, float a) { vec2 d = p - at; float s = sin(a), k = cos(a); return at + vec2(d.x * k - d.y * s, d.x * s + d.y * k); }
float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float noise(vec2 p) {
	vec2 i = floor(p), f = p - i; f = f * f * (3. - 2. * f);
	return mix(mix(hash(i), hash(i + vec2(1., 0.)), f.x), mix(hash(i + vec2(0., 1.)), hash(i + vec2(1.)), f.x), f.y);
}
/* a pattern that keeps moving one way: two copies take turns, each back at its own place when it shows most */
vec3 stream(vec2 p, vec2 way, float t) { float f = fract(t), g = fract(t + .5); return mix(pic(p - way * (f - .5)), pic(p - way * (g - .5)), abs(1. - 2. * f)); }
/* the light of a sonar beam, as scripts/look-art/blue.js draws it, turned by a */
float sweep(vec2 d, float a) { float k = fract((atan(d.y, d.x) + 1.2 - a) / 6.2831853); return k < .24 ? .42 * k / .24 : 0.; }
/* for asking how far something moves: everything within r of a point gets that point's answer, so it stays in shape */
vec2 whole(vec2 p, vec2 at, float r) { return mix(p, at, near(p, at, r * 1.8, r * .8)); }
/* a branch held at its root: how far this point swings when the tip swings by one */
vec2 limb(vec2 p, vec2 root, vec2 tip, float swing) {
	vec2 d = p - root, way = tip - root;
	float u = clamp(dot(d, way) / dot(way, way), 0., 1.);
	return vec2(-way.y, way.x) / length(way) * swing * u * (1. - smoothstep(60., 150., distance(d, way * u)));
}
/* how much pink (x) and blue (y) ink of scripts/look-art/riso.js lies here */
vec2 inks(vec3 c) {
	float blue = clamp((1. - c.r / .965) / (1. - .227), 0., 1.);
	return vec2(clamp((1. - c.g / (.937 * mix(1., .310, blue))) / (1. - .282), 0., 1.), blue);
}
/*
 * A big wheel as scripts/look-art/nganwat.js draws it, turned by a. Its upper half is used twice, because the
 * legs stand in the lower one; the cabins are taken out of the rim and hung back on, level.
 */
vec3 wheel(vec3 c, vec2 p, vec2 hub, float r, float cars, float a) {
	vec2 d = p - hub;
	if (length(d) > r * 1.17) return c;
	float pitch = 6.2831853 / cars, s = r * .085, side = hub.x - r * 1.18;
	vec2 q = turn(p, hub, a) - hub;
	if (q.y > 0.) q = -q;
	float far = length(q), at = atan(q.y, q.x);
	if (far > r * .83) {
		float off = mod(at - .1, pitch) - pitch * .5, spoke = pitch * .5 - abs(off);
		if (spoke < .02 && far < r) far -= r * 2. / 9.;
		else at -= off - (off - pitch * .2 * floor(off / (pitch * .2) + .5));
		q = vec2(cos(at), sin(at)) * far;
	}
	q += hub;
	vec3 turned = pic(q) - pic(vec2(side, q.y)) + pic(vec2(side, p.y));
	/* the legs stand in front of the rim: taken from where nothing hangs over them */
	vec2 foot = normalize(vec2(r * .52, 1052. - hub.y));
	float along = abs(d.x) * foot.x + d.y * foot.y, leg = d.y > 0. ? 1. - smoothstep(r * .013, r * .02, abs(abs(d.x) * foot.y - d.y * foot.x)) : 0.;
	turned = mix(turned, along > r * .8 ? pic(hub + vec2(d.x < 0. ? -1. : 1., 1.) * foot * r * 1.2 + d - vec2(d.x < 0. ? -1. : 1., 1.) * foot * along) : c, leg);
	vec2 hang = vec2(0., s * .66);
	float cabin = floor((atan(d.y - hang.y, d.x) + a - .1) / pitch + .5) * pitch + .1;
	vec2 e = d - hang - r * vec2(cos(cabin - a), sin(cabin - a));
	return mix(turned, pic(hub + hang + r * vec2(cos(cabin), sin(cabin)) + e), 1. - smoothstep(s - 1., s + .6, length(vec2(e.x, max(abs(e.y) - s * .16, 0.)))));
}

void main() {
	vec2 p = (vec2(gl_FragCoord.x, u_size.y - gl_FragCoord.y) - u_start) / u_scale;
	float t = u_time;
	vec3 o = pic(p), c = o;
	{${motion}
	}
	c = mix(o, clamp(c, 0., 1.), u_ease);
	/* never lighter or darker than the picture gets, or than it already is here */
	float l = lum(c), still = lum(o), low = min(u_tones.x, still), high = max(u_tones.y, still);
	if (l > high) c *= pow(high / l, 1. / 2.2);
	if (l < low) c = mix(c, o, clamp((low - l) / max(still - l, .0001), 0., 1.));
	gl_FragColor = vec4(c, 1.);
}`;
}
