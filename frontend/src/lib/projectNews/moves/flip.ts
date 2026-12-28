/** Flip: it pops up and turns over. A page opens like a book. */
import { APPEARS, blank, find, formerFace, IN, jolt, OUT, SOFT, word, type Moves } from './shared';

const NONE = { transform: 'none' };
const RISES: Keyframe[] = [{ transform: 'translateY(12px)', opacity: 0 }, { transform: 'none', opacity: 1 }];

export const flip: Moves = {
	landsAfter: 500,
	post(scene, { host, near }) {
		const body = find(host, '.body');
		scene.style(body, 'transform-origin', '22px 112%');
		jolt(scene, near, 120, -3);
		scene.act(find(host, '.title'), RISES, 240, { delay: 230, easing: OUT });
		scene.act(find(host, '.text'), RISES, 240, { delay: 300, easing: OUT });
		return scene.act(body, [
			{ transform: 'scale(.05) rotate(-26deg)', opacity: 0, easing: OUT }, { opacity: 1, offset: 0.1 }, { transform: 'scale(1.12) rotate(4deg)', offset: 0.42, easing: SOFT },
			{ transform: 'scale(.95) rotate(-1.6deg)', offset: 0.64, easing: SOFT }, { transform: 'scale(1.02) rotate(.5deg)', offset: 0.83, easing: SOFT }, NONE
		], 660);
	},
	async page(scene, { host }) {
		const body = find(host, '.body')!, cover = scene.add(host, blank(body, 'sheet', 'book', 'color-mix(in srgb, var(--w-accent) 12%, var(--w-lift))'));
		scene.act(body, [{ opacity: 0 }, { opacity: 0, offset: 0.99 }, { opacity: 1 }], 240);
		scene.act(find(host, '.in'), APPEARS, 300, { delay: 420 });
		await scene.act(cover, [{ transform: 'translateY(18px) scale(.7)', opacity: 0, easing: OUT }, { transform: 'translateY(-3px) scale(1.04)', opacity: 1, offset: 0.7 }, NONE], 280);
		await scene.wait(140);
		scene.act(body, [NONE, { transform: 'rotateY(9deg)', offset: 0.5 }, NONE], 620, { delay: 120, easing: SOFT });
		await scene.act(cover, [{ transform: 'rotateY(0)', filter: 'brightness(1)' }, { transform: 'rotateY(-95deg)', filter: 'brightness(.45)' }], 430, { easing: 'cubic-bezier(.5,0,.8,.7)', fill: 'both' });
		cover.remove();
		await scene.wait(200);
	},
	async picture(scene, { host }) {
		const body = find(host, '.body')!, back = scene.add(host, blank(body, 'print', 'image', 'var(--w-raise)'));
		back.style.transformOrigin = '50% 50%';
		scene.hide(body);
		await scene.act(back, [{ transform: 'translateY(20px) scale(.6)', opacity: 0, easing: OUT }, { transform: 'translateY(-4px) scale(1.05)', opacity: 1, offset: 0.7 }, NONE], 280);
		await scene.wait(110);
		await scene.act(back, [{ transform: 'rotateY(0)', filter: 'brightness(1)' }, { transform: 'rotateY(90deg)', filter: 'brightness(.45)' }], 230, { easing: IN, fill: 'both' });
		back.remove();
		scene.show(body);
		await scene.act(body, [{ transform: 'rotateY(-90deg)', filter: 'brightness(1.6)', easing: OUT }, { transform: 'rotateY(18deg)', filter: 'brightness(1)', offset: 0.58, easing: SOFT }, { transform: 'rotateY(-6deg)', offset: 0.82, easing: SOFT }, NONE], 480);
	},
	comment(scene, { host, first }) {
		scene.act(find(host, '.body'), [NONE, { transform: 'rotateY(-13deg)', offset: 0.3, easing: SOFT }, { transform: 'rotateY(6deg)', offset: 0.65, easing: SOFT }, NONE], 480);
		scene.act(find(host, '.pin'), [{ transform: 'scale(0)' }, { transform: 'scale(1.9)', offset: 0.45 }, { transform: 'scale(.85)', offset: 0.75 }, NONE], 420, { easing: SOFT });
		return scene.act(find(host, '.count'), first
			? [{ transform: 'scale(0) rotate(-50deg)', easing: OUT }, { transform: 'scale(1.25) rotate(9deg)', offset: 0.55, easing: SOFT }, NONE]
			: [{ transform: 'rotateY(0)' }, { transform: 'rotateY(360deg)' }], 460);
	},
	reply(scene, { host, first }) {
		const body = find(host, '.body'), tag = find(host, '.tag');
		scene.style(body, 'transform-origin', '22px 112%');
		scene.style(tag, 'transform-origin', first ? '0 0' : '50% 50%');
		word(scene, host);
		scene.act(body, [NONE, { transform: 'rotate(-2.4deg)', offset: 0.3, easing: SOFT }, { transform: 'rotate(1.2deg)', offset: 0.62, easing: SOFT }, NONE], 460, { easing: OUT });
		return first
			? scene.act(tag, [{ transform: 'translate(-60px,-14px) scale(0) rotate(-40deg)', easing: OUT }, { transform: 'translate(5px,2px) scale(1.18) rotate(7deg)', offset: 0.5, easing: SOFT }, { transform: 'scale(.95) rotate(-2deg)', offset: 0.75, easing: SOFT }, NONE], 520)
			: scene.act(tag, [{ transform: 'rotateX(0)' }, { transform: 'rotateX(360deg)' }], 460, { easing: 'cubic-bezier(.4,0,.2,1.2)' });
	},
	async solved(scene, { host }) {
		const body = find(host, '.body'), seal = find(host, '.seal');
		scene.hide(seal);
		scene.act(find(host, '.tag'), [NONE, { transform: 'translateY(9px)', offset: 0.45 }, NONE], 640, { easing: SOFT });
		await scene.act(body, [{ transform: 'rotateX(0)', filter: 'brightness(1)' }, { transform: 'rotateX(89deg)', filter: 'brightness(.5)' }], 240, { easing: IN });
		scene.show(seal);
		await scene.act(body, [{ transform: 'rotateX(-89deg)', filter: 'brightness(1.5)', easing: OUT }, { transform: 'rotateX(16deg)', filter: 'brightness(1)', offset: 0.6, easing: SOFT }, { transform: 'rotateX(-5deg)', offset: 0.82, easing: SOFT }, NONE], 460);
	},
	/** The old page turns away over the new one. */
	async edit(scene, { host, was, quick }) {
		word(scene, host);
		if (!was) return;
		await scene.act(formerFace(scene, host, was), [{ transform: 'rotateY(0)', filter: 'brightness(1)' }, { transform: 'rotateY(-94deg)', filter: 'brightness(.45)' }], quick ? 200 : 440, { easing: 'cubic-bezier(.45,0,.75,.7)', fill: 'both' });
	},
	vote: (scene, arrow) => scene.act(arrow, [{ transform: 'rotateX(0)' }, { transform: 'rotateX(360deg)' }], 420, { easing: OUT })
};
