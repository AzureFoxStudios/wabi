import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PICKER_EDGE, reactionPickerPosition } from './reactionPickerPosition';

const windows = [
	{ name: 'desktop', view: { width: 1280, height: 800 }, picker: { width: 440, height: 500 } },
	{ name: 'phone', view: { width: 390, height: 844 }, picker: { width: 366, height: 500 } }
];

describe('the reaction picker is fully inside the window', () => {
	for (const { name, view, picker } of windows) {
		for (const x of [0, 2, view.width / 2, view.width - 2]) {
			for (const y of [0, 70, view.height / 2, view.height - 2]) {
				test(`${name}, click at ${x},${y}`, () => {
					const { left, top } = reactionPickerPosition({ x, y }, picker, view);
					expect(left).toBeGreaterThanOrEqual(PICKER_EDGE);
					expect(top).toBeGreaterThanOrEqual(PICKER_EDGE);
					expect(left + picker.width).toBeLessThanOrEqual(view.width - PICKER_EDGE);
					expect(top + picker.height).toBeLessThanOrEqual(view.height - PICKER_EDGE);
				});
			}
		}
	}

	test('it does not cover the click while a side has room', () => {
		const picker = { width: 440, height: 500 };
		const view = { width: 1280, height: 800 };
		for (const click of [{ x: 1000, y: 700 }, { x: 1000, y: 90 }, { x: 1000, y: 400 }, { x: 300, y: 400 }]) {
			const { left, top } = reactionPickerPosition(click, picker, view);
			const covered = click.x >= left && click.x <= left + picker.width && click.y >= top && click.y <= top + picker.height;
			expect(covered).toBe(false);
		}
	});

	test('a window smaller than the picker still shows its top left, where the search box is', () => {
		expect(reactionPickerPosition({ x: 100, y: 100 }, { width: 440, height: 500 }, { width: 300, height: 300 })).toEqual({ left: PICKER_EDGE, top: PICKER_EDGE });
	});
});

test('the picker placed at a message drops its composer placement', () => {
	const css = readFileSync(join(import.meta.dir, '..', 'EmojiPicker.svelte'), 'utf8');
	const anchored = css.match(/:global\(\.reaction-picker-anchor\) \.emoji-picker \{([^}]*)\}/)?.[1] ?? '';
	expect(anchored).toContain('position: static;');
	// A shared rule once shifted the popover by half its width, so it left a phone's screen.
	const shared = readFileSync(join(import.meta.dir, '..', '..', '..', 'styles', 'components', 'ml-actions.css'), 'utf8');
	expect(shared).not.toMatch(/\.reaction-picker-anchor[^{]*\{[^}]*transform/);
});
