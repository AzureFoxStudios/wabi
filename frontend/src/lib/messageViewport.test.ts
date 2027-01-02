import { describe, expect, test } from 'bun:test';
import { isNearMessageBottom, showNewest, stillFollows } from './messageViewport';

describe('conversation viewport following', () => {
	test('follows the latest messages when already near the bottom', () => {
		expect(isNearMessageBottom({ scrollHeight: 1000, scrollTop: 500, clientHeight: 400 })).toBe(true);
		expect(isNearMessageBottom({ scrollHeight: 1000, scrollTop: 472, clientHeight: 400 })).toBe(true);
	});

	test('does not steal reading position when the user is in history', () => {
		expect(isNearMessageBottom({
			scrollHeight: 2000,
			scrollTop: 500,
			clientHeight: 700
		})).toBe(false);
	});

	test('uses a bounded non-negative threshold', () => {
		expect(isNearMessageBottom({ scrollHeight: 100, scrollTop: 0, clientHeight: 100 }, -5)).toBe(true);
	});
});

describe('the newest message is followed until the reader goes up', () => {
	/**
	 * A conversation in a window 400 high. Like in a browser it cannot be scrolled past its end, and when it
	 * gets shorter the window stays at the new end, also when the conversation grows again afterwards.
	 */
	function conversation(height: number) {
		let top = 0;
		const end = () => Math.max(0, height - list.clientHeight);
		const list = {
			clientHeight: 400,
			get scrollHeight() { return height; },
			set scrollHeight(to: number) { height = to; top = Math.min(top, end()); },
			get scrollTop() { return top; },
			set scrollTop(to: number) { top = Math.max(0, Math.min(to, end())); }
		};
		return list;
	}
	const opened = (height: number) => { const list = conversation(height); showNewest(list as unknown as HTMLElement); return list; };

	test('a picture that gets its height before the browser tells of the scroll is no reader', () => {
		const list = opened(1000);
		list.scrollHeight = 1700;
		expect(stillFollows(list, true)).toBe(true);
		list.scrollHeight = 2400;
		expect(stillFollows(list, true)).toBe(true);
	});

	test('going up ends it as far up as ever, in one go or pixel by pixel, also while pictures arrive', () => {
		for (const [step, grows] of [[1, 0], [1, 30], [40, 0], [500, 900]]) {
			const list = opened(3000);
			const end = list.scrollTop;
			while (stillFollows(list, true) && list.scrollTop > 0) { list.scrollHeight += grows; list.scrollTop -= step; }
			const went = end - list.scrollTop;
			expect([step, went > 128 && went <= 128 + step]).toEqual([step, true]);
		}
	});

	test('a conversation that got shorter is followed from its new end', () => {
		const list = opened(5000);
		list.scrollHeight = 1500;
		expect(stillFollows(list, true)).toBe(true);
		// A picture gets its height right after: the window stands where it stood, nobody has gone up.
		list.scrollHeight = 2200;
		expect(list.scrollTop).toBe(1100);
		expect(stillFollows(list, true)).toBe(true);
		showNewest(list as unknown as HTMLElement);
		list.scrollTop -= 200;
		expect(stillFollows(list, true)).toBe(false);
	});

	test('whoever reads further up stays there, and is followed again from the end on', () => {
		const list = opened(3000);
		list.scrollTop = 900;
		expect(stillFollows(list, false)).toBe(false);
		list.scrollTop = 2500;
		expect(stillFollows(list, false)).toBe(true);
		expect(stillFollows(conversation(3000), true)).toBe(false);
	});
});
