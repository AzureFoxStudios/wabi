/**
 * After a pull the view glides on and comes to rest. Here that goes by the clock: as long and as far on a slow machine as on a
 * fast screen. `OrbitControls` by itself counts pictures, so a large model crept on for many seconds.
 */
export function createModelGlide(camera: any, controls: any) {
	const drawn = { from: camera.position.clone(), at: controls.target.clone(), turned: camera.quaternion.clone() };
	/**
	 * The view moved since the last picture. Every picture takes `dampingFactor` of what is left of a glide, and the last one all
	 * of it. What is left then is so small that it is less than a pixel close up too.
	 */
	const moved = (): boolean => {
		const least = controls.dampingFactor * 1.5e-5, far = camera.position.distanceTo(controls.target) * least;
		const so = drawn.from.distanceTo(camera.position) > far || drawn.at.distanceTo(controls.target) > far
			|| drawn.turned.angleTo(camera.quaternion) > least; // straight from above it only turns
		drawn.from.copy(camera.position);
		drawn.at.copy(controls.target);
		drawn.turned.copy(camera.quaternion);
		return so;
	};
	return {
		moved,
		/** The view after `seconds` more. True while it glides on. */
		step(seconds: number): boolean {
			// Never nothing: the first picture after a rest can come at once.
			controls.dampingFactor = Math.max(0.01, 1 - 0.93 ** (seconds * 60));
			controls.update(seconds);
			return moved();
		}
	};
}
