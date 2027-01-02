/**
 * Draws a model when there is something new to see, and rests otherwise. A model nobody touches,
 * drawn sixty times a second, empties a phone, and a large one holds up the whole page.
 */
export function createModelRenderLoop(
	/** Draws once. True while the next picture will be another one: a clip plays, the view still glides. */
	renderFrame: () => boolean,
	/** After a rest: the time that went by is not part of the clip. */
	resetClock: () => void,
	schedule: (callback: FrameRequestCallback) => number = requestAnimationFrame,
	cancel: (handle: number) => void = cancelAnimationFrame
) {
	let active = false;
	let disposed = false;
	let drawing = false;
	let frame = 0;

	const draw = () => {
		frame = 0;
		if (!active || disposed) return;
		let more = false;
		drawing = true;
		try {
			more = renderFrame();
		} finally {
			drawing = false;
		}
		if (more && active && !disposed) frame = schedule(draw);
	};

	/** Something in the picture changed. While it is being drawn, `renderFrame` says whether to go on. */
	const request = () => {
		if (!active || disposed || drawing || frame) return;
		resetClock();
		frame = schedule(draw);
	};

	const stop = () => {
		if (frame) cancel(frame);
		frame = 0;
	};

	return {
		request,
		/** Before the browser shows the page again: a canvas with a new size is empty until it is drawn. */
		drawNow() {
			if (!active || disposed || drawing) return;
			if (frame) stop();
			else resetClock();
			draw();
		},
		/** Only while the canvas can be seen. */
		setActive(next: boolean) {
			if (disposed || active === next) return;
			active = next;
			if (next) request();
			else stop();
		},
		dispose() {
			stop();
			disposed = true;
		}
	};
}
