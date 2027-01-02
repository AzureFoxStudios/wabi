import { expect, test } from 'bun:test';
import { PerspectiveCamera } from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { createModelGlide } from './modelGlide';

/** Somebody pulls the view round by one radian and lets go, on a screen that shows `rate` pictures a second. */
function letGo(rate: number) {
	const camera = new PerspectiveCamera();
	camera.position.set(0, 0, 5);
	const controls: any = new OrbitControls(camera, null);
	controls.enableDamping = true;
	const glide = createModelGlide(camera, controls);
	controls._sphericalDelta.theta = 1;
	let pictures = 1;
	while (glide.step(1 / rate) && pictures < 9999) pictures++;
	return { seconds: pictures / rate, turned: controls.getAzimuthalAngle() as number };
}

test('a glide lasts as long and goes as far on every screen, and nothing worth seeing is left of it', () => {
	for (const rate of [15, 30, 60, 90, 120, 144, 240]) {
		const { seconds, turned } = letGo(rate);
		expect(Math.abs(seconds - 2.55), `${rate} pictures a second`).toBeLessThan(2 / rate + 0.01);
		expect(1 - turned, `${rate} pictures a second`).toBeLessThan(2e-5);
		expect(turned).toBeLessThanOrEqual(1);
	}
});

test('a picture right after a rest still moves the view, and a view nobody pulls rests', () => {
	const camera = new PerspectiveCamera();
	camera.position.set(0, 0, 5);
	const controls: any = new OrbitControls(camera, null);
	controls.enableDamping = true;
	const glide = createModelGlide(camera, controls);
	expect(glide.step(1 / 60)).toBe(false);
	controls._sphericalDelta.theta = 1;
	expect(glide.step(0)).toBe(true);
});
