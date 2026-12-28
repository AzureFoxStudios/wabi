/**
 * Parcel Pals. Miso has the route, Bean has the wings. Coordinates are drawn on
 * a 400-unit stage. Every pose is drawn from the rig, including the two stills.
 */
export function drawScene(canvas, id, t) {
	const size = canvas.width;
	const layer = document.createElement('canvas');
	layer.width = layer.height = size;
	const c = layer.getContext('2d');
	c.scale(size / 400, size / 400);
	c.lineJoin = c.lineCap = 'round';
	const ink = '#392339', ivory = '#fff4dc', light = '#fffdf1', rust = '#cc4838';
	const gold = '#ffc13f', sun = '#ffe980', orange = '#ff823b', peach = '#ffb75d';
	const red = '#f73c63', berry = '#b91957', leaf = '#52d5ad', sea = '#177f84';
	const sky = '#5addff', blue = '#2189e9', ocean = '#274885', violet = '#8663ec';
	const fur = '#753740', paws = '#512f42', pink = '#ff8995';
	const { PI, sin, cos, abs, max, min, pow, exp } = Math;
	const cycle = t * PI * 2;
	const clamp = n => min(1, max(0, n));
	const phase = (a, b) => clamp((t - a) / (b - a));
	const ease = p => p * p * (3 - 2 * p);
	const spring = p => 1 - exp(-6 * p) * cos(11 * p);
	const pulse = (a, b) => sin(PI * phase(a, b));
	function pose(x, y, r, scale, fn, sy = scale) {
		c.save();
		c.translate(x, y);
		c.rotate(r);
		c.scale(scale, sy);
		fn();
		c.restore();
	}
	function paint(path, fill, w, stroke = ink) {
		if (fill) { c.fillStyle = fill; c.fill(path); }
		if (w) { c.lineWidth = w; c.strokeStyle = stroke; c.stroke(path); }
	}
	function path(d, fill, w = 6, stroke) { paint(new Path2D(d), fill, w, stroke); }
	function line(d, w = 5, color = ink) { path(d, null, w, color); }
	function oval(x, y, rx, ry, color, w = 0, r = 0, stroke = ink) {
		const p = new Path2D();
		p.ellipse(x, y, rx, ry, r, 0, 2 * PI);
		paint(p, color, w, stroke);
	}
	function dot(x, y, radius, fill, w) { oval(x, y, radius, radius, fill, w); }
	function box(x, y, width, height, radius, fill, w = 6) {
		const p = new Path2D();
		p.roundRect(x, y, width, height, radius);
		paint(p, fill, w);
	}
	function clip(d, fn) {
		c.save(); c.clip(new Path2D(d)); fn(); c.restore();
	}
	function shade(a, b, y0, y1) {
		const g = c.createLinearGradient(0, y0, 0, y1);
		g.addColorStop(0, a); g.addColorStop(1, b); return g;
	}
	function glint(x, y, s, r = 0, color = sun) {
		if (s <= .02) return;
		pose(x, y, r, s, () => {
			path('M0 -22 Q4 -3 17 0 Q4 3 0 22 Q-4 3 -17 0 Q-4 -3 0 -22Z', color, 4);
		});
	}
	function heart(x, y, s, r = 0, color = red) {
		if (s <= .005) return;
		pose(x, y, r, s, () => {
			path('M0 28 C-68 -6 -20 -50 0 -20 C20 -50 68 -6 0 28Z', color, 5);
			line('M-20 -10 Q-19 -17 -12 -17', 5, light);
		});
	}
	function drop(x, y, s, r, color = sky) {
		if (s <= .01) return;
		pose(x, y, r, s, () => {
			path('M0 -20 Q-24 15 0 15 Q24 15 0 -20Z', color, 4);
			line('M-4 3 L-3 0', 4, light);
		});
	}
	function tail(x, y, r, s) {
		pose(x, y, r, s, () => {
			const shape = 'M-4 34 C-55 37 -137 21 -143 -53 C-148 -117 -88 -121 -81 -74 C-76 -38 -59 -23 -6 -24 Q23 5 -4 34Z';
			path(shape, orange, 0);
			clip(shape, () => {
				path('M-161 -30 Q-120 -54 -69 -32 L-59 -57 Q-112 -86 -159 -57Z', rust, 0);
				path('M-145 -80 Q-119 -94 -83 -76 L-70 -127 H-158Z', ivory, 0);
				path('M-129 21 Q-115 -18 -82 -33 L-103 -58 Q-142 -36 -155 -15Z', fur, 0);
				path('M-50 55 Q-68 6 -29 -28 L-60 -36 Q-105 -3 -94 45Z', fur, 0);
				line('M-133 -70 Q-131 -89 -116 -92', 7, light);
			});
			line(shape, 7);
		});
	}
	function paw(x, y, r, s, pads = false) {
		pose(x, y, r, s, () => {
			oval(0, 0, 21, 26, paws, 6);
			if (pads) {
				oval(0, 5, 10, 8, pink);
				for (const i of [-1, 0, 1]) dot(i * 9, -11 + abs(i) * 4, 3.5, peach);
			} else line('M-8 10 Q-4 14 4 14', 3, fur);
		});
	}
	function head(x, y, r, sx, mood = 'smile', hat = true, sy = sx, ear = 0) {
		pose(x, y, r, sx, () => {
			for (const sign of [-1, 1]) pose(sign * 64, -47, sign * (.12 + ear), sign, () => {
				path('M-38 -6 C-33 -31 6 -59 22 -45 Q42 -22 18 22Z', ivory, 7);
				path('M-20 -13 Q21 -56 14 -4 L7 12Z', fur, 4);
				path('M-5 -7 Q9 -24 11 -3 L6 10Z', pink, 0);
			}, 1);
			const face = 'M-89 -8 Q-88 -53 -46 -64 Q-14 -77 16 -68 Q13 -74 10 -78 Q29 -76 38 -65 Q81 -58 89 -11 L99 -14 L93 3 L105 8 Q100 20 92 22 L98 29 C69 83 -63 83 -98 31 L-91 24 Q-103 20 -105 9 L-94 3 L-100 -11Z';
			path(face, shade(orange, rust, -45, 52), 0);
			clip(face, () => {
				oval(0, 74, 115, 65, rust);
				for (const sign of [-1, 1]) pose(0, 0, 0, sign, () => {
					path('M14 32 C36 20 61 -21 97 1 L113 -18 L114 75 L14 81Z', ivory, 0);
					path('M17 -27 Q26 -52 48 -41 Q60 -31 48 -26 Q34 -26 24 -19Z', ivory, 0);
					path('M22 -5 C32 -19 56 -22 59 -5 Q51 26 20 35Z', fur, 0);
					oval(65, 22, 15, 9, pink, 0, -.13);
					line('M58 22 l4 -5 M66 24 l5 -6', 2.4, red);
				}, 1);
				oval(0, 35, 40, 28, ivory);
				oval(-25, -48, 8, 4, peach, 0, -.42);
			});
			line(face, 7);
			for (const sign of [-1, 1]) pose(sign * 37, 3, 0, sign, () => {
				if (mood === 'sleep') line('M-10 -1 Q0 9 11 0', 6);
				else if (mood === 'laugh') line('M-10 4 Q0 -11 12 3', 7);
				else if (mood === 'squeeze') line('M8 -11 L-8 1 L10 8', 6);
				else if (mood === 'love') heart(0, -1, .39);
				else if (mood === 'shock') {
					dot(0, 0, 15, light, 4);
					dot(-2, 2, 6, ink);
				} else {
					oval(0, 0, 9.8, 13, ink);
					dot(-2 * sign, -5, 3.7, light);
					if (mood === 'lost') line('M-10 -26 Q-4 -20 8 -20', 5);
				}
			}, 1);
			path('M-10 12 Q-10 5 0 6 Q11 5 11 12 Q7 21 0 21 Q-7 21 -10 12Z', ink, 0);
			oval(-3, 10, 3.5, 1.7, fur);
			if (mood === 'shock' || mood === 'lost') oval(0, 35, mood === 'shock' ? 9 : 5, 9, pink, 4);
			else if (mood === 'laugh' || mood === 'love') {
				path('M-16 28 Q0 31 16 28 Q11 55 -4 48 Q-14 44 -16 28Z', ink, 4);
				oval(1, 42, 8, 5, red);
			} else line('M-16 28 Q-9 38 0 26 Q8 37 16 28', 4);
			if (hat) pose(-23, -61, -.15, 1, () => {
				path('M-45 -1 Q-62 -26 -36 -36 Q-5 -53 30 -37 Q46 -30 37 -6Z', shade(sky, blue, -45, 2), 6);
				path('M-45 -6 Q-10 -14 38 -7 Q66 -2 40 5 Q11 11 -42 5Z', ocean, 5);
				box(-13, -32, 28, 18, 4, sun, 3.2);
				line('M-12 -30 L1 -21 L13 -30', 2.7);
				line('M-37 -24 Q-33 -30 -24 -31', 4, light);
			});
		}, sy);
	}
	function body(x, y, r, s, wind = 0) {
		pose(x, y, r, s, () => {
			path('M-53 -17 Q-92 78 -27 79 H29 Q94 76 55 -19Z', rust);
			oval(0, 32, 43, 40, ivory);
			pose(-53, 1, wind, 1, () => {
				path('M6 3 Q-28 -28 -87 -14 L-64 5 L-84 21 Q-39 8 -8 27Z', red);
				line('M-63 -5 Q-47 -8 -37 -4', 5, pink);
			});
			path('M-64 -22 Q3 1 64 -22 L62 4 Q54 26 0 24 Q-58 23 -68 1Z', red, 6);
			dot(-34, 12, 11, gold, 4);
			dot(-37, 8, 3, light);
		});
	}
	function bird(x, y, r, s, flap, blink = false, front = false) {
		pose(x, y, r, s, () => {
			pose(-31, 12, flap, 1, () => {
				path('M8 -7 Q-43 -39 -25 -5 L-32 -7 Q-24 21 7 15Z', blue, 5);
			});
			line('M-8 34 L-13 44 L-21 44 M12 34 L14 43 L22 43', 5);
			const plumage = 'M-36 5 Q-38 -22 -14 -29 Q-23 -53 -3 -36 Q12 -57 13 -30 Q40 -21 37 8 Q40 39 1 39 Q-39 40 -36 5Z';
			path(plumage, shade(sky, blue, -35, 36), 0);
			clip(plumage, () => { oval(3, 33, 35, 27, ivory); });
			line(plumage, 5.5);
			for (const sign of [-1, 1]) {
				const xx = sign * 15 + (front ? 0 : 3);
				if (blink) pose(xx, 0, 0, 1, () => line('M-5 0 q5 -8 10 0', 4));
				else oval(xx, -2, 4.5, 6.5, ink);
				oval(sign * 24 + (front ? 0 : 2), 8, 6, 4, pink);
			}
			pose(front ? 0 : 4, 6, 0, 1, () => path('M-8 -1 Q-2 -9 9 -1 Q7 12 -1 10Z', gold, 3.7));
			pose(31, 12, -flap, -1, () => path('M8 -7 Q-43 -39 -25 -5 L-32 -7 Q-24 21 7 15Z', blue, 5), 1);
		}, abs(s));
	}
	function mail(x, y, r, s, fill = light) {
		pose(x, y, r, s, () => {
			box(-61, -40, 122, 80, 8, fill);
			line('M-57 32 L-14 0 H12 L56 33', 4, '#dba26e');
			path('M-58 -34 L-9 5 Q0 12 10 4 L57 -34', null, 5);
			heart(0, 5, .53, -.09);
			line('M36 22 h11 M29 29 h18', 3, blue);
		});
	}
	function stars(a, b, s = 1) {
		glint(a, b, s * (.95 + sin(cycle) * .11), .12);
		glint(a + 24, b - 25, s * (.5 - sin(cycle) * .14), -.12, ivory);
	}

	if (id === 'tea') {
		// A beat of anticipation, then Bean cannonballs into Miso's break.
		const p = phase(.04, .37), q = phase(.37, .72);
		const fall = ease(phase(.51, .88));
		const wobble = sin(q * PI * 4) * exp(-3 * q);
		const up = 20 * pulse(.39, .55), y = 158 + 20 * pulse(.24, .37) - up;
		const cup = 'M-116 -13 Q-109 115 -51 125 H51 Q109 115 116 -13Z';
		pose(201, 219, wobble * .095, 1, () => {
			oval(103, 32, 55, 53, sea, 7);
			oval(110, 31, 29, 26, ivory, 6);
			oval(0, -11, 116, 29, light, 7);
			oval(0, -7, 107, 21, '#8d4b3d');
		});
		head(167 + 6 * wobble, y, -.09 - .32 * pulse(.32, .63), .87, t < .34 ? 'smile' : t < .67 ? 'shock' : 'squeeze', false, .87 - .12 * pulse(.38, .55), .16 * wobble);
		if (t < .42) bird(319 - p * 54, 65 + p * p * 163, -.7 + 2 * p, .71, sin(p * 15) * .9);
		if (t > .37) {
			const splash = pulse(.37, .85);
			for (let i = 0; i < 8; i++) {
				const dx = i % 2 ? -1 : 1;
				const f = phase(.365 + i * .009, .77 + i * .018);
				drop(263 + dx * (17 + f * (53 + i * 11)), 219 - (107 + i * 10) * 4 * f * (1 - f) + 34 * f,
					splash * (.4 + i % 3 * .23), dx * (.3 + f) + (f > .55 ? PI : 0), i % 2 ? peach : gold);
			}
			if (splash > 0) pose(254, 232, 0, .96, () => {
				path('M-54 2 Q-81 -37 -71 -54 Q-59 -67 -47 -39 Q-34 -13 -30 -67 Q-26 -104 -9 -78 Q8 -42 34 -64 Q75 -96 63 -53 Q28 -16 36 1Z', peach, 5);
			}, splash);
		}
		if (t > .53) bird(255 - fall * 5, 239 - spring(phase(.53, 1)) * 69, .34 - .2 * fall, .83, .6 - .3 * fall, true);
		pose(201, 218, wobble * .095, 1, () => {
			path(cup, shade(leaf, '#08aaa7', -18, 113));
			clip(cup, () => {
				line('M-112 -9 Q-8 31 115 -9', 12, light);
				line('M-113 71 Q-10 160 113 71', 15, sea);
				line('M-91 14 Q-89 38 -78 53', 9, '#bdfcda');
			});
			line('M-116 -13 Q-109 115 -51 125 H51 Q109 115 116 -13 Q0 24 -116 -13Z', 7);
			heart(7, 61, .95, -.1, light);
			line('M74 -10 L78 37', 4);
			pose(79, 50, -.17 - wobble, 1, () => { box(-13, -13, 26, 35, 4, gold, 4); dot(0, -6, 2, ink); });
			paw(-86, -16, -.45, .8);
			paw(1, 0, .1, .83);
		});
		stars(60, 119, 1);
		if (t > .73) heart(296, 95, .48 * spring(phase(.73, 1)), .32);
	}
	if (id === 'parcel') {
		// The lid moves on a hinge. The parcel's landing shoves the flaps back up.
		const drop = phase(0, .28), bounce = pulse(.28, .47);
		const rise = spring(phase(.33, .94));
		const pop = rise > 1 ? 1 + (rise - 1) * .29 : rise;
		pose(197, 243 - 81 * (1 - drop * drop) - 13 * bounce, (.18 * (1 - drop) + .1 * bounce) * -1, 1, () => {
			box(-108, -42, 216, 151, 15, '#ac5c43');
			pose(99, -36, -pop * 1.95, 1, () => {
				path('M0 4 L-109 2 L-111 -24 L4 -20 Z', gold);
				line('M-48 -2 v-15', 11, light);
			});
			if (pop > .06) {
				head(2, 69 - 175 * pop, -.15 * pop, 1.02, pop > .9 ? 'laugh' : 'shock', true, .94 + .1 * bounce, bounce * .2);
				mail(12, 40 - pop * 74, .12, .92, light);
			}
			pose(-105, -36, 1.98 * pop, 1, () => {
				path('M0 4 L105 1 L109 -22 L-3 -21Z', peach);
				line('M62 -2 v-16', 14, light);
			});
			const d = 'M-111 -33 L-1 -16 L111 -33 V83 Q111 99 95 101 L0 113 L-98 102 Q-111 101 -111 82Z';
			path(d, '#f3a34b');
			path('M0 -16 L111 -33 V88 L96 100 L0 112Z', '#d06a44', 0);
			line(d, 7);
			path('M-20 -18 L0 -16 L22 -19 L22 25 L0 31 L-20 26Z', sun, 4);
			line('M0 34 L0 110', 5);
			line('M-95 20 v59 M-82 82 h9', 6, '#ffd687');
			pose(-50, 50, -.13, .44, () => { box(-59, -39, 118, 78, 10, ivory, 8); heart(0, 1, .93); });
			line('M41 70 l45 -5 M54 79 l33 -4', 6);
			if (pop > .5) {
				paw(-76, -33, .33, .87);
				paw(70, -30, -.4, .83);
			}
			bird(83 + 24 * pop, -93 - pop * 67 - 13 * pulse(.33, .66), .1 + .5 * bounce, .91, .75 * sin(4 * cycle), t < .29);
		});
		if (pop > .1) {
			heart(68, 123, .64 * pop, -.42);
			glint(67, 59, pop, -.2);
			glint(267, 40, .75 * pop);
			glint(341, 178, pop, .09);
		}
	}
	if (id === 'airmail') {
		const drift = sin(cycle);
		for (let i = 0; i < 5; i++) {
			const k = (t + i * .19) % 1;
			if (k < .08 || k > .92) continue;
			const xx = 298 - 249 * k;
			pose(xx, 85 + i * 61 - 34 * (1 - k), -.23, sin(k * PI), () => {
				line('M-23 1 H26 M32 1 H39', 10, ink);
				line('M-22 1 H25', 4, ivory);
			});
		}
		pose(197, 224 + 18 * drift, -.20 + .12 * cos(cycle), .95, () => {
			tail(-16, -8, -.15 + .11 * drift, 1.05);
			body(2, -40, -.1, 1, -.34 + .15 * sin(3 * cycle));
			head(29, -72 + sin(cycle * 2) * 5, .16, .91, 'laugh', true, .9, .17 * drift);
			path('M-145 -19 L177 2 L-100 68 L-35 23Z', ivory, 7);
			path('M-98 68 L-51 87 L178 2 L-34 22Z', ocean, 7);
			path('M-51 85 L176 2 L-2 123Z', blue, 6);
			path('M-108 15 L178 2 L-1 124Z', light, 7);
			path('M-75 20 L-6 94 L124 17 L-17 78Z', '#a6d9f9', 0);
			line('M-35 60 L69 23', 6, red);
			heart(-9, 39, .46, -.21);
			paw(9, 0, .2, .8); paw(88, -8, .34, .71);
		});
		bird(86 + cos(cycle) * 16, 121 + sin(2 * cycle) * 23, .2 - .18 * drift, .78, sin(5 * cycle), drift < -.9);
		stars(313, 92, 1);
		glint(95, 321, .84, -.1, sky);
	}
	if (id === 'nap') {
		const breath = -cos(cycle);
		mail(212, 308, -.08, 1.54, gold);
		mail(200, 292, .08, 1.59);
		mail(191, 278, -.05, 1.51, '#94dce9');
		tail(170, 201 + breath * 6, -.18, .95);
		oval(173, 200 + breath * 6, 105, 64 - breath * 7, rust, 7, -.14);
		paw(113, 255, -.26, .84);
		pose(235, 199 + 5 * breath, .22, 1, () => {
			head(0, 0, 0, 1.04, 'sleep', false, .92);
			paw(53, 58, -.45, .89, true);
		});
		bird(145, 97 + breath * 9, -.21, .83, -.42, true);
		const puff = .75 + .24 * breath;
		pose(257 + puff * 17, 222 - puff * 13, -.28, puff, () => {
			path('M-27 7 C-7 -8 -18 -35 13 -35 C43 -38 47 10 25 15 Q14 21 -27 7Z', '#acf0fadd', 5);
			line('M7 -24 Q13 -30 22 -23', 5, light);
		});
		for (let i = 0; i < 3; i++) {
			const p = (t + i / 3) % 1;
			pose(291 + 44 * p, 108 - 72 * p, -.07 - p * .2, pow(sin(PI * p), .5) * (.7 + p * .5), () => {
				line('M-12 -11 h23 l-22 23 h24', 12);
				line('M-12 -11 h23 l-22 23 h24', 5.5, sun);
			});
		}
		glint(70, 292, .83);
	}

	if (id === 'shelter') {
		const rock = sin(cycle), bob = sin(2 * cycle);
		for (let i = 0; i < 11; i++) {
			const p = (t * 2 + i * .39) % 1;
			drop(62 + (i * 97 % 308) - 36 * p, 32 + p * 256, .52 * sin(PI * p), .16, sky);
		}
		oval(201, 337, 144, 25, '#a2e4fb', 5);
		line('M72 340 q19 7 50 6 M296 337 l31 -1', 5, light);
		tail(142, 300, .16 + .06 * rock, .83);
		body(163, 254, -.06, .9);
		paw(113, 325, -.6, .85, true);
		paw(202, 324, .6, .91, true);
		pose(237, 284, -.1 + rock * .04, 1, () => {
			line('M-11 7 Q-4 45 14 26 Q24 20 12 -24 L-9 -202', 17);
			line('M-11 7 Q-4 45 14 26 Q24 20 12 -24 L-9 -202', 8, leaf);
		});
		head(163, 200 + 4 * rock, .12 + .06 * rock, .91, rock > .81 ? 'laugh' : 'smile', false, .89);
		paw(238, 271, -.41, .87);
		paw(92, 260, -.86, .9);
		bird(295 - 12 * rock, 285 - 31 * max(0, bob), -.07 + .13 * rock, -.98, .32 + bob * .56, bob > .29, true);
		pose(211, 98, .05 + .052 * rock, 1, () => {
			const canopy = 'M-161 43 Q-145 -38 -35 -58 Q12 -66 29 -41 Q107 -55 142 39 Q77 16 35 34 Q-31 17 -70 42 Q-109 25 -161 43Z';
			path(canopy, shade('#b5f886', leaf, -59, 20));
			clip(canopy, () => {
				line('M-176 51 Q-8 10 165 43', 41, sea);
				line('M-164 29 Q-50 -12 139 24', 5, sea);
				line('M-68 36 Q-38 -32 26 -43 Q70 -37 126 22 M31 30 Q31 -4 26 -42', 5, sea);
				line('M-107 -11 Q-86 -30 -65 -32 M-52 -38 L-45 -40', 6, light);
			});
			oval(69, -19, 7, 5, light); dot(84, -9, 4, light);
			if (bob < 0) drop(139, 49 - 10 * bob, -.66 * bob, -.14);
		});
		heart(280 + 5 * rock, 189 + 4 * bob, .65 + .12 * rock, -.21);
	}
	if (id === 'cheers') {
		const pull = phase(.02, .21);
		const launch = phase(.21, .89);
		const recoil = pulse(.21, .44);
		const smile = t > .49;
		const hit = .21;
		const colors = [sky, gold, red, leaf, violet];
		for (let i = 0; i < 30; i++) {
			const v = phase(hit + i % 5 * .012, .8 + (i % 8) * .097);
			const x = 246 + ((i * 71 % 357) - 220) * v;
			const y = 211 - (121 + i % 6 * 18) * 4 * v * (1 - v) + 114 * v;
			if (v > 0 && v < 1) pose(x, y, 17 * v + i, min(1, 14 * v, 7 * (1 - v)), () => {
				if (i % 4 === 0) glint(0, 0, .89, 0, colors[i % 5]);
				else box(-5, -11, 10, 22, 3, colors[i % 5], 3);
			});
		}
		pose(171 - recoil * 13, 249 + recoil * 11, -.11 - .18 * recoil, 1, () => {
			body(0, 13, -.05, 1);
			head(0, -48, -.08, 1, smile ? 'laugh' : t < hit ? 'squeeze' : 'shock', false, 1, recoil * .3);
			pose(-22, -100, -.2, 1, () => {
				const cone = 'M-39 6 L4 -86 L37 6 Q-1 21 -39 6Z';
				path(cone, sun);
				clip(cone, () => line('M-44 -15 L38 6 M-31 -47 L31 -30', 15, red));
				line(cone, 6);
				dot(4, -84, 13, red, 5);
			});
			pose(63, 24, .72 - .17 * recoil, .93, () => {
				line('M0 54 q-29 47 -58 36', 6);
				const horn = 'M-47 -44 L0 67 L47 -44Z';
				path(horn, gold);
				clip(horn, () => line('M-56 -12 L32 27 M-41 -48 L43 -8', 15, red));
				line(horn, 6);
				oval(0, -45, 47, 13, berry, 6);
			});
			paw(56, 39, .52, .9);
			paw(-32 - 31 * pull, 39 + pull * 12, -.2, .91, true);
		});
		if (launch > 0) {
			const fly = spring(phase(.23, .85));
			bird(246 + 41 * fly, 245 - 129 * fly, -.3 + .67 * recoil, .88 * min(1, 10 * launch), .6 + sin(cycle * 5) * .41, smile);
			heart(234, 56, .48 * fly, -.29);
			stars(304, 292, .96);
			glint(67, 81, .88);
			glint(337, 166, .64 + .38 * recoil, .13, sky);
		}
	}
	if (id === 'detour') {
		tail(170, 293, .27, .89);
		body(161, 249, .18, 1);
		head(162, 170, -.25, 1.02, 'lost');
		bird(298, 187, .59, .95, .8, false, true);
		pose(219, 288, .11, 1, () => {
			path('M-123 -53 L-40 -67 L42 -42 L123 -71 L116 41 L40 62 L-34 41 L-118 57Z', ivory, 7);
			path('M-40 -63 L42 -38 L40 58 L-34 37Z', '#ffd490', 0);
			path('M-111 7 Q-91 -24 -68 5 L-74 36 L-110 45Z M69 -41 L112 -58 L99 -12 L76 -19Z', leaf, 0);
			line('M-37 -61 L-31 40 M41 -42 L40 57', 4, fur);
			c.save(); c.setLineDash([7, 11]); line('M-91 -27 C-11 -4 -33 27 18 3 S69 38 78 11', 6, ocean); c.restore();
			line('M72 -15 L89 4 M71 4 L91 -16', 9, red);
			paw(-110, 0, -.33, .91); paw(112, -14, .23, .8);
		});
		pose(310, 74, .26, .86, () => {
			const q = 'M-24 -9 C-35 -44 33 -50 17 -9 Q13 1 0 4 V13';
			line(q, 27); line(q, 15, gold); dot(0, 36, 9, gold, 5);
		});
		glint(254, 56, .63);
	}
	if (id === 'heart') {
		tail(157, 274, -.04, .96);
		pose(199, 196, -.09, 1, () => {
			body(-10, 21, 0, 1.08);
			head(-14, -50, -.08, 1.04, 'love', false);
			heart(1, 76, 2.81, .05);
			mail(2, 66, -.08, .97);
			paw(-83, 63, -1.02, 1.01); paw(82, 49, 1.08, 1);
		});
		bird(302, 121, .35, .98, .78, true);
		heart(302, 48, .54, .18);
		heart(64, 88, .66, -.45, pink);
		glint(69, 177, .88);
		glint(328, 268, 1.12);
		glint(296, 304, .58);
	}

	// A single white die-cut rim around the union keeps overlapping poses legible
	// on both light and dark themes. The rest of the canvas stays transparent.
	const out = canvas.getContext('2d');
	out.clearRect(0, 0, size, size);
	for (let i = 0; i < 24; i++) {
		const a = i * PI / 12;
		out.drawImage(layer, Math.round(cos(a) * size * .016), Math.round(sin(a) * size * .016));
	}
	out.globalCompositeOperation = 'source-in';
	out.fillStyle = '#fffdf8';
	out.fillRect(0, 0, size, size);
	out.globalCompositeOperation = 'source-over';
	out.drawImage(layer, 0, 0);
}
