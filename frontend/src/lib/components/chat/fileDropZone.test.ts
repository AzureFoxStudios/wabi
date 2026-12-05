import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createFileDropHandlers, type FileDragEvent } from './fileDropZone';

// Dragging a file from the desktop into a conversation stages it in that conversation's composer.
// Channels had this; DMs and groups (their own views since July) had no drop handling at all, so
// the browser refused the drag or opened the file over the app.

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

function drag(types: string[], files: File[] = [], taken = false) {
	const event = {
		dataTransfer: { types, files, dropEffect: 'unset' },
		defaultPrevented: taken,
		claimed: false,
		stopped: false,
		preventDefault() { this.claimed = true; this.defaultPrevented = true; },
		stopPropagation() { this.stopped = true; }
	};
	return event as typeof event & FileDragEvent;
}

function zone(accepts = true) {
	const seen = { active: [] as boolean[], files: [] as File[][] };
	const handlers = createFileDropHandlers(() => ({
		accepts: () => accepts,
		onActive: (active) => { seen.active.push(active); },
		onFiles: (files) => { seen.files.push(files); }
	}));
	return { handlers, seen };
}

const file = new File(['hello'], 'notes.txt', { type: 'text/plain' });

describe('file drop zone', () => {
	test('a dragged file is accepted, announced, and handed to the view on drop', () => {
		const { handlers, seen } = zone();
		const enter = drag(['Files']);
		handlers.enter(enter);
		expect(enter.claimed).toBe(true);
		expect(seen.active).toEqual([true]);

		// A browser only delivers `drop` to a target whose dragover was accepted.
		const over = drag(['Files']);
		handlers.over(over);
		expect(over.claimed).toBe(true);
		expect(over.dataTransfer!.dropEffect).toBe('copy');

		const drop = drag(['Files'], [file]);
		handlers.drop(drop);
		expect(drop.claimed).toBe(true);
		expect(seen.files).toEqual([[file]]);
		expect(seen.active).toEqual([true, false]);
	});

	test('drags that carry no files (text, channel rows, cards) pass through untouched', () => {
		const { handlers, seen } = zone();
		for (const step of ['enter', 'over', 'leave', 'drop'] as const) {
			const event = drag(['text/plain']);
			handlers[step](event);
			expect(event.claimed).toBe(false);
			expect(event.stopped).toBe(false);
			expect(event.dataTransfer!.dropEffect).toBe('unset');
		}
		expect(seen).toEqual({ active: [], files: [] });
	});

	test('a view with nowhere to put files refuses the drag instead of letting the browser open the file', () => {
		const { handlers, seen } = zone(false);
		handlers.enter(drag(['Files']));
		const over = drag(['Files']);
		handlers.over(over);
		expect(over.claimed).toBe(true);
		expect(over.dataTransfer!.dropEffect).toBe('none');
		const drop = drag(['Files'], [file]);
		handlers.drop(drop);
		expect(drop.claimed).toBe(true);
		expect(seen).toEqual({ active: [], files: [] });
	});

	test('a drop zone inside the view that already took the event keeps it', () => {
		const { handlers, seen } = zone();
		const enter = drag(['Files'], [], true);
		handlers.enter(enter);
		expect(seen.active).toEqual([]);
		const over = drag(['Files'], [], true);
		handlers.over(over);
		expect(over.dataTransfer!.dropEffect).toBe('unset');
		expect(over.stopped).toBe(false);
		handlers.drop(drag(['Files'], [file], true));
		expect(seen.files).toEqual([]);
	});

	test('moving across child elements keeps the overlay; leaving the view clears it', () => {
		const { handlers, seen } = zone();
		handlers.enter(drag(['Files']));
		handlers.enter(drag(['Files'])); // entered a child (or the overlay itself)
		handlers.leave(drag(['Files'])); // left the first element
		expect(seen.active).toEqual([true]);
		handlers.leave(drag(['Files']));
		expect(seen.active).toEqual([true, false]);
		// A stray extra leave never drives the count below zero.
		handlers.leave(drag(['Files']));
		handlers.enter(drag(['Files']));
		expect(seen.active).toEqual([true, false, true]);
	});

	test('the channel stream and both DM views take drops the same way, adding to the selection', () => {
		for (const view of ['../Chat.svelte', '../DmConversationView.svelte', '../DMMessageView.svelte']) {
			const source = read(view);
			expect(source).toContain('use:fileDropZone={fileDrop}');
			expect(source).toContain('<FileDropOverlay />');
			expect(source).toContain("chatComposer?.receiveFiles(files, 'append')");
			expect(source).toMatch(/accepts: \(\) => Boolean\(chatComposer\)/);
			expect(source).not.toMatch(/on:drop=|ondrop=/);
		}
	});
});
