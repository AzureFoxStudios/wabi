import { expect, test } from 'bun:test';
import { channelsInset, SERVER_RAIL_WIDTHS, stageInsets, stubsInset, type FrameParts, type FrameSide } from './railFrame';

const frame = (rail: FrameSide, channels: FrameSide): FrameParts => ({
	rail: { side: rail, width: SERVER_RAIL_WIDTHS.full },
	channels: { side: channels, width: 240 },
	stubs: { side: channels === 'left' ? 'right' : 'left', width: 48 }
});

test('the server rail stands on the side it was given, wherever the channel list is', () => {
	expect(stageInsets(frame('left', 'left'))).toEqual({ left: 324, right: 48 });
	expect(stageInsets(frame('right', 'left'))).toEqual({ left: 240, right: 132 });
	expect(stageInsets(frame('right', 'right'))).toEqual({ left: 48, right: 324 });
	expect(stageInsets(frame('left', 'right'))).toEqual({ left: 132, right: 240 });
});

test('the grip of the channel list is measured from where the list begins', () => {
	expect(channelsInset(frame('left', 'left'))).toBe(84);
	expect(channelsInset(frame('right', 'left'))).toBe(0);
	expect(channelsInset(frame('left', 'right'))).toBe(0);
	// The strip of stubs, and a panel pinned beside it, can be on the same side.
	expect(channelsInset({ ...frame('right', 'right'), stubs: { side: 'right', width: 48 + 360 } })).toBe(492);
});

test('the rail keeps the edge of the window, and the strip of stubs begins inside it', () => {
	expect(stubsInset(frame('right', 'left'))).toBe(84);
	expect(stubsInset(frame('left', 'right'))).toBe(84);
	expect(stubsInset(frame('left', 'left'))).toBe(0);
	expect(stubsInset(frame('right', 'right'))).toBe(0);
	// However wide the panel beside the strip is, the rail does not hear of it.
	expect(stubsInset({ ...frame('right', 'left'), stubs: { side: 'right', width: 48 + 360 } })).toBe(84);
});
