/** Drop: it falls in and lands, like the cards. */
import { find, formerFace, IN, jolt, OUT, SOFT, word, type Moves } from './shared';

const NONE = { transform: 'none' };

export const drop: Moves = {
	landsAfter: 330,
	post(scene, { host, near }) {
		const body = find(host, '.body');
		scene.style(body, 'transform-origin', '50% 100%');
		jolt(scene, near, 290);
		return scene.act(body, [
			{ transform: 'translateY(-110px) rotate(-7deg)', opacity: 0, easing: IN }, { opacity: 1, offset: 0.12 },
			{ transform: 'translateY(0) rotate(0) scale(1.07,.76)', offset: 0.44, easing: OUT }, { transform: 'translateY(-16px) rotate(1.5deg) scale(.97,1.06)', offset: 0.64, easing: 'ease-in' },
			{ transform: 'translateY(0) scale(1.03,.92)', offset: 0.82, easing: OUT }, NONE
		], 680);
	},
	/** A sheet of paper: it sways on its way down. */
	page(scene, { host }) {
		const body = find(host, '.body');
		scene.style(body, 'transform-origin', '50% 0');
		return scene.act(body, [
			{ transform: 'translate(-34px,-130px) rotate(-16deg)', opacity: 0, easing: SOFT }, { opacity: 1, offset: 0.12 },
			{ transform: 'translate(38px,-84px) rotate(13deg)', offset: 0.32, easing: SOFT }, { transform: 'translate(-24px,-42px) rotate(-9deg)', offset: 0.6, easing: SOFT },
			{ transform: 'translate(9px,-10px) rotate(4deg)', offset: 0.82, easing: SOFT }, NONE
		], 1250);
	},
	picture(scene, { host, near }) {
		const body = find(host, '.body');
		scene.style(body, 'transform-origin', '50% 100%');
		jolt(scene, near, 330);
		return scene.act(body, [
			{ transform: 'translateY(-130px) rotate(18deg)', opacity: 0, easing: IN }, { opacity: 1, offset: 0.12 },
			{ transform: 'translateY(-2px) rotate(-7deg)', offset: 0.45, easing: OUT }, { transform: 'translateY(-12px) rotate(3deg)', offset: 0.64, easing: 'ease-in' },
			{ transform: 'translateY(0) rotate(-1.5deg) scale(1.02,.95)', offset: 0.82, easing: OUT }, NONE
		], 740);
	},
	comment(scene, { host, first }) {
		const body = find(host, '.body'), count = find(host, '.count');
		scene.style(body, 'transform-origin', '50% 100%');
		scene.act(find(host, '.pin'), [
			{ transform: 'translateY(-120px) scale(1.6)', opacity: 0, easing: IN }, { opacity: 1, offset: 0.2 },
			{ transform: 'translateY(0) scale(1.5,.6)', offset: 0.55, easing: OUT }, { transform: 'translateY(-9px)', offset: 0.76, easing: 'ease-in' }, NONE
		], 460);
		scene.act(count, first
			? [{ transform: 'translateY(-60px)', opacity: 0, easing: IN }, { transform: 'scale(1.15,.7)', opacity: 1, offset: 0.55, easing: OUT }, NONE]
			: [{ ...NONE, easing: OUT }, { transform: 'translateY(-9px)', offset: 0.4, easing: IN }, { transform: 'scale(1.12,.78)', offset: 0.7 }, NONE], 420, { delay: 200 });
		return scene.act(body, [NONE, { transform: 'translateY(4px) rotate(1.4deg)', offset: 0.35, easing: OUT }, NONE], 280, { delay: 240 });
	},
	reply(scene, { host, first }) {
		const body = find(host, '.body'), tag = find(host, '.tag');
		scene.style(body, 'transform-origin', '100% 50%');
		scene.style(tag, 'transform-origin', '50% 100%');
		word(scene, host);
		scene.act(tag, first
			? [{ transform: 'translateY(-90px) rotate(12deg)', opacity: 0, easing: IN }, { opacity: 1, offset: 0.15 }, { transform: 'translateY(0) scale(1.12,.7)', offset: 0.5, easing: OUT }, { transform: 'translateY(-7px)', offset: 0.72, easing: 'ease-in' }, NONE]
			: [{ ...NONE, easing: OUT }, { transform: 'translateY(-12px)', offset: 0.35, easing: IN }, { transform: 'scale(1.1,.76)', offset: 0.65 }, NONE], 480);
		return scene.act(body, [NONE, { transform: 'translateY(5px) rotate(1.6deg)', offset: 0.35, easing: OUT }, { transform: 'translateY(-1px) rotate(-.4deg)', offset: 0.7 }, NONE], 320, { delay: first ? 235 : 300 });
	},
	solved(scene, { host }) {
		const body = find(host, '.body')!, seal = find(host, '.seal');
		word(scene, host);
		scene.act(seal, [{ transform: 'rotate(24deg) scale(3)', opacity: 0, easing: IN }, { opacity: 1, offset: 0.3 }, { transform: 'rotate(-8deg) scale(.86)', offset: 0.6, easing: OUT }, { transform: 'rotate(-8deg)' }], 380);
		const ring = document.createElement('span');
		ring.style.cssText = 'position:absolute;right:12px;top:10px;width:38px;height:38px;box-sizing:border-box;border-radius:50%;border:2px solid var(--w-ok);opacity:0;pointer-events:none';
		scene.act(scene.add(body, ring), [{ transform: 'scale(.8)', opacity: 0.9 }, { transform: 'scale(2)', opacity: 0 }], 420, { delay: 225, easing: OUT });
		return scene.act(body, [NONE, { transform: 'translateY(4px) scale(1.01,.95)', offset: 0.3, easing: OUT }, NONE], 260, { delay: 225 });
	},
	/** The new sheet comes down on the old one, which slides away under it. */
	edit(scene, { host, was, quick }) {
		const pace = quick ? 0.55 : 1, body = find(host, '.body');
		word(scene, host);
		if (was) {
			const old = formerFace(scene, host, was);
			scene.style(body, 'z-index', '1');
			void scene.act(old, [{ transform: 'none', opacity: 1 }, { transform: 'none', opacity: 1, offset: 0.45 }, { transform: 'translate(-14px,16px) rotate(-6deg)', opacity: 0 }], 620 * pace, { easing: SOFT, fill: 'both' });
		}
		scene.style(body, 'transform-origin', '50% 0');
		return scene.act(body, [
			{ transform: 'translate(26px,-74px) rotate(11deg)', opacity: 0, easing: SOFT }, { opacity: 1, offset: 0.18 },
			{ transform: 'translate(-7px,-16px) rotate(-4deg)', offset: 0.62, easing: IN }, NONE
		], 560 * pace).then(() => scene.wait(60 * pace));
	},
	vote: (scene, arrow, up) => scene.act(arrow, [
		{ ...NONE, easing: OUT }, { transform: `translateY(${up ? -11 : 11}px) scale(1.25)`, offset: 0.35, easing: IN }, { transform: 'translateY(0) scale(1.15,.75)', offset: 0.7 }, NONE
	], 380)
};
