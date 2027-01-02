import { describe, expect, test } from 'bun:test';
import { createModelRenderLoop } from './modelRenderLoop';

/** A loop whose frames come when the test says so. `more` is what the next drawing answers. */
function model(more = false) {
	const frames = new Map<number, FrameRequestCallback>();
	let nextFrame = 1;
	const seen = { drawn: 0, clockResets: 0, more, fails: false };
	const loop = createModelRenderLoop(
		() => {
			seen.drawn++;
			if (seen.fails) throw new Error('This drawing failed');
			return seen.more;
		},
		() => { seen.clockResets++; },
		(callback) => { const id = nextFrame++; frames.set(id, callback); return id; },
		(id) => { frames.delete(id); }
	);
	return {
		loop,
		seen,
		waiting: () => frames.size,
		/** The browser reaches its next frame. */
		next() {
			const [id, callback] = [...frames][0];
			frames.delete(id);
			callback(0);
			return callback;
		}
	};
}

describe('model render visibility', () => {
	test('pauses offscreen work and resumes without a hidden-time jump', () => {
		const { loop, seen, waiting, next } = model(true);
		loop.setActive(true);
		loop.setActive(true);
		expect(waiting()).toBe(1);
		expect(seen.clockResets).toBe(1);
		const first = next();
		expect(seen.drawn).toBe(1);
		expect(waiting()).toBe(1);

		loop.setActive(false);
		expect(waiting()).toBe(0);
		first(0); // A callback already queued before cancellation must be harmless.
		loop.request();
		loop.drawNow();
		expect(seen.drawn).toBe(1);
		expect(waiting()).toBe(0);
		loop.setActive(true);
		expect(seen.clockResets).toBe(2);
		loop.dispose();
		expect(waiting()).toBe(0);
		loop.setActive(true);
		loop.request();
		loop.drawNow();
		expect(waiting()).toBe(0);
		expect(seen.drawn).toBe(1);
	});
});

describe('a model nobody touches', () => {
	test('is drawn once, then left alone until something changes', () => {
		const { loop, seen, waiting, next } = model();
		loop.setActive(true);
		next();
		expect(waiting()).toBe(0);
		loop.request();
		loop.request();
		expect(waiting()).toBe(1);
		next();
		expect(seen.drawn).toBe(2);
		expect(waiting()).toBe(0);
	});

	test('is drawn on and on while a clip plays or the view glides, and the clock runs through', () => {
		const { loop, seen, waiting, next } = model(true);
		loop.setActive(true);
		for (let i = 0; i < 5; i++) next();
		loop.request(); // A click meanwhile adds no second frame and takes no time from the clip.
		expect(seen).toMatchObject({ drawn: 5, clockResets: 1 });
		expect(waiting()).toBe(1);
		seen.more = false;
		next();
		expect(waiting()).toBe(0);
		loop.request(); // Played again after a rest of any length: the clip goes on where it stood.
		expect(seen.clockResets).toBe(2);
	});

	test('is drawn at once in its new size, in place of the frame that waited', () => {
		const { loop, seen, waiting, next } = model();
		loop.setActive(true);
		loop.drawNow();
		expect(seen).toMatchObject({ drawn: 1, clockResets: 1 });
		expect(waiting()).toBe(0);
		loop.drawNow();
		expect(seen).toMatchObject({ drawn: 2, clockResets: 2 });
		seen.more = true;
		loop.request();
		next();
		loop.drawNow();
		expect(seen).toMatchObject({ drawn: 4, clockResets: 3 });
		expect(waiting()).toBe(1);
	});

	test('can be drawn again after a drawing that failed', () => {
		const { loop, seen, waiting, next } = model();
		loop.setActive(true);
		seen.fails = true;
		expect(next).toThrow('This drawing failed');
		expect(waiting()).toBe(0);
		seen.fails = false;
		loop.request();
		next();
		expect(seen.drawn).toBe(2);
	});
});
