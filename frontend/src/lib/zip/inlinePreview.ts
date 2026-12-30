import { writable, type Readable } from 'svelte/store';
import type { ZipPreviewEntry } from './zipPreview';

export type InlineContent = { text: string } | { image: Blob };

/** The one open box under a file of an archive. */
export interface InlinePreview {
	entry: ZipPreviewEntry | null;
	loading: boolean;
	text: string | null;
	/** Address of the unpacked picture; let go when the box closes or shows something else. */
	imageUrl: string | null;
	error: unknown;
}

const CLOSED: InlinePreview = { entry: null, loading: false, text: null, imageUrl: null, error: null };

export function createInlinePreview(deps: {
	read: (entry: ZipPreviewEntry) => Promise<InlineContent>;
	createUrl: (image: Blob) => string;
	revokeUrl: (url: string) => void;
}): { shown: Readable<InlinePreview>; toggle: (entry: ZipPreviewEntry) => Promise<void>; reset: () => void } {
	let now = CLOSED;
	const shown = writable(now);

	function show(next: InlinePreview): void {
		if (now.imageUrl) deps.revokeUrl(now.imageUrl);
		now = next;
		shown.set(next);
	}

	async function toggle(entry: ZipPreviewEntry): Promise<void> {
		if (now.entry === entry) return show(CLOSED);
		// An answer counts only while this very question is the one on screen.
		const asked: InlinePreview = { ...CLOSED, entry, loading: true };
		show(asked);
		let answer: Partial<InlinePreview>;
		try {
			const content = await deps.read(entry);
			if (now !== asked) return;
			answer = 'text' in content ? { text: content.text } : { imageUrl: deps.createUrl(content.image) };
		} catch (error) {
			if (now !== asked) return;
			answer = { error: error ?? new Error('No reason given') };
		}
		show({ ...CLOSED, entry, ...answer });
	}

	return { shown, toggle, reset: () => show(CLOSED) };
}
