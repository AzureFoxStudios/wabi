import { expect, test } from 'bun:test';
import { DirectLine, type GivesWay } from './directLine';

type Picture = 'camera' | 'screen';

/** A line in numbers. What does not fit through waits, five seconds at most, and everything behind it waits as long. */
class Line {
	private at = 0;
	private waiting = 0;
	private readonly line = new DirectLine();
	/** Looks at which the voice came more than a second late, and at which a picture went out. */
	late = 0;
	shown = 0;
	/** How often a picture went out again after it was held back. */
	tries = 0;

	/** `fits`: kilobits a second from here to there. `answer`: ms until an answer when nothing waits.
	 *  Chromium makes the voice smaller by itself, Safari and Firefox do not, and Firefox does not say what fits through. */
	constructor(public fits: number, public answer = 40, private readonly browser: 'chromium' | 'safari' | 'firefox' = 'chromium', public answersWait = 0) {}

	get held(): readonly GivesWay[] { return this.line.held; }

	run(seconds: number, ...pictures: Picture[]): this {
		Object.assign(this, { late: 0, shown: 0, tries: 0 });
		for (let gone = 0; gone < seconds; gone += 2) {
			const voice = this.browser === 'chromium' ? 12 : this.held.includes('voice-16') ? 40 : this.held.includes('voice-32') ? 56 : 88;
			const going = pictures.filter((one) => !this.held.includes(one)), least = voice + 35 * going.length;
			const sent = Math.max(least, Math.min(this.fits, 88 + 900 * going.length));
			this.waiting = Math.max(0, Math.min(5 * this.fits, this.waiting + 2 * (sent - this.fits)));
			this.at += 2000;
			const wait = 1000 * this.waiting / this.fits;
			if (wait > 1000) this.late++;
			if (going.length) this.shown++;
			const room = this.browser === 'firefox' ? null : going.length ? Math.max(least, 0.95 * this.fits) : this.browser === 'safari' ? voice : Math.min(140, 0.9 * this.fits);
			const changed = this.line.look({ at: this.at, pair: 'a', room, trip: this.answer + wait + this.answersWait, lost: 0 },
				[...pictures, ...(this.browser === 'chromium' ? [] : ['voice-32', 'voice-16'] as const)]);
			if (changed && pictures.some((one) => !this.held.includes(one) && !going.includes(one))) this.tries++;
		}
		return this;
	}
}

for (const browser of ['chromium', 'safari', 'firefox'] as const) {
	test(`${browser}: on one bar of signal the picture goes and the voice comes on time, and it is back when the line is good`, () => {
		const line = new Line(3000, 40, browser).run(60, 'camera');
		expect(line).toMatchObject({ held: [], late: 0 });
		line.fits = 50; line.answer = 600;
		line.run(40, 'camera');
		expect(line.held).toContain('camera');
		// For ten minutes: a picture is tried now and then, ever more rarely, and the voice hardly notices.
		line.run(600, 'camera');
		expect(line.tries).toBeWithin(1, 6);
		expect(line.shown).toBeLessThan(30);
		expect(line.late).toBeLessThan(browser === 'chromium' ? 1 : 25);
		line.fits = 3000; line.answer = 40;
		line.run(320, 'camera');
		expect(line.held).toEqual([]);
	});
}

test('a short bad moment on a good line costs the picture a quarter of a minute', () => {
	const line = new Line(3000).run(60, 'camera');
	line.fits = 40;
	line.run(12, 'camera');
	expect(line.held).toEqual(['camera']);
	line.fits = 3000;
	expect(line.run(16, 'camera').held).toEqual([]);
});

test('the camera gives way first, and the shared screen stays when that is enough', () => {
	const line = new Line(3000).run(30, 'camera', 'screen');
	line.fits = 78; // for a small voice and one picture
	expect(line.run(30, 'camera', 'screen').held).toEqual(['camera']);
	line.fits = 40;
	expect(line.run(30, 'camera', 'screen').held).toEqual(['camera', 'screen']);
	// The one that went last comes back first.
	line.fits = 3000;
	expect(line.run(14, 'camera', 'screen').held).toEqual(['camera']);
	expect(line.run(20, 'camera', 'screen').held).toEqual([]);
});

test('a late answer is not enough while there is a lot of room: the other side has the weak line', () => {
	const line = new Line(3000).run(20, 'camera');
	line.answersWait = 3000;
	expect(line.run(60, 'camera').held).toEqual([]);
});

test('a far line is not a weak one', () => {
	expect(new Line(900, 650).run(120, 'camera').held).toEqual([]);
	const further = new Line(900).run(30, 'camera');
	further.answer = 650; // the network changed under the call
	expect(further.run(120, 'camera').held).toEqual([]);
});

test('a camera that was switched off is forgotten, and gets its chance when it is on again', () => {
	const line = new Line(50, 600).run(20, 'camera');
	expect(line.held).toEqual(['camera']);
	expect(line.run(4).held).toEqual([]);
	line.fits = 3000;
	expect(line.run(30, 'camera')).toMatchObject({ held: [], late: 0 });
});
