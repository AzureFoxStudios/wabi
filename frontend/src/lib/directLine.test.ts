import { expect, test } from 'bun:test';
import { DirectLine, type GivesWay } from './directLine';

type Picture = 'camera' | 'screen';

/** A line in numbers. What does not fit through waits, five seconds at most, and everything behind it waits as long. */
class Line {
	private at = 0;
	private waiting = 0;
	private readonly line = new DirectLine();
	/** Seconds in which the voice came more than a second late, and in which a picture went out. */
	late = 0;
	shown = 0;
	/** How often a picture went out again after it was held back. */
	tries = 0;

	/** `fits`: kilobits a second from here to there. `answer`: ms until an answer when nothing waits.
	 *  Chromium makes the voice smaller by itself, Safari and Firefox do not, and Firefox does not say what fits through. */
	constructor(public fits: number, public answer = 40, private readonly browser: 'chromium' | 'safari' | 'firefox' = 'chromium', public answersWait = 0) {}

	/** The other one says so when the words from here come late. Its message takes a second. */
	says = false;
	/** So much of the words from there had to be made up here. */
	madeUp = 0;

	get held(): readonly GivesWay[] { return this.line.held; }

	run(seconds: number, ...pictures: Picture[]): this {
		Object.assign(this, { late: 0, shown: 0, tries: 0 });
		for (let gone = 0; gone < seconds; gone++) {
			const voice = this.browser === 'chromium' ? 12 : this.held.includes('voice-16') ? 40 : this.held.includes('voice-32') ? 56 : 88;
			const going = pictures.filter((one) => !this.held.includes(one)), least = voice + 35 * going.length;
			// The browser sends less as soon as something waits, but never less than the least of each.
			const sent = Math.max(least, Math.min((this.waiting ? 0.85 : 1) * this.fits, 88 + 900 * going.length));
			const tooMuch = this.says && this.waiting > this.fits;
			this.waiting = Math.max(0, Math.min(5 * this.fits, this.waiting + sent - this.fits));
			this.at += 1000;
			const wait = 1000 * this.waiting / this.fits;
			if (wait > 1000) this.late++;
			if (going.length) this.shown++;
			const room = this.browser === 'firefox' ? null : going.length ? Math.max(least, 0.95 * this.fits) : this.browser === 'safari' ? voice : Math.min(140, 0.9 * this.fits);
			const voiceSmall = this.browser === 'chromium' && room! < 88;
			const changed = this.line.look({ at: this.at, pair: 'a', room, trip: this.answer + wait + this.answersWait, lost: 0, madeUp: this.madeUp, tooMuch, voiceSmall },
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
		line.run(30, 'camera');
		expect(line.held).toContain('camera');
		// For ten minutes no picture is tried where the browser says that the voice has less than it wants. Elsewhere the voice is
		// made whole now and then, ever more rarely, and then small again.
		expect(line.run(600, 'camera')).toMatchObject({ tries: 0, shown: 0 });
		expect(line.late).toBeLessThan(browser === 'chromium' ? 1 : 50);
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
	const back = [line.held.join()];
	for (let seconds = 0; seconds < 60; seconds++) back.push(line.run(1, 'camera', 'screen').held.join());
	expect([...new Set(back)]).toEqual(['camera,screen', 'camera', '']);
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

test('when the other one says that the words come in pieces the pictures go at once, and are back by themselves', () => {
	const line = new Line(3000).run(60, 'camera', 'screen');
	line.says = true;
	line.fits = 50; line.answer = 600;
	line.run(3, 'camera', 'screen');
	expect(line.held).toEqual(['camera', 'screen']);
	expect(line.run(60, 'camera', 'screen').late).toBeLessThan(8);
	line.fits = 3000; line.answer = 40;
	expect(line.run(90, 'camera', 'screen').held).toEqual([]);
});

test('a voice that no browser makes smaller gets small as soon as the other one says that the words come in pieces', () => {
	const line = new Line(3000, 40, 'firefox').run(60);
	line.says = true;
	line.fits = 50; line.answer = 600;
	expect(line.run(4).held).toEqual(['voice-32', 'voice-16']);
	expect(line.run(20).late).toBeLessThan(8);
});

test('when the words of the other one come in pieces the own pictures go as well: they may be in the way', () => {
	const line = new Line(3000).run(60, 'camera');
	line.madeUp = 0.8;
	expect(line.run(1, 'camera').held).toEqual(['camera']);
	expect(line.run(120, 'camera').held).toEqual(['camera']); // for as long as that lasts
	line.madeUp = 0.02;
	expect(line.run(300, 'camera').held).toEqual([]);
});

test('a line that has been full for minutes is not taken for one that is far away', () => {
	const line = new Line(3000).run(60, 'camera');
	line.answersWait = 3000; line.fits = 100;
	expect(line.run(400, 'camera')).toMatchObject({ held: ['camera'], tries: 0 });
});
