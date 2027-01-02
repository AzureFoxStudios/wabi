/**
 * What the GIF picker shows: the answer to the newest question and to no other. The words in the
 * field are that question, the GIFs of the day while it is empty.
 */
import { writable } from 'svelte/store';

const PAGE = { limit: 12 };
const TYPING_PAUSE = 250;

export interface Gif {
	id: string | number;
	title: string;
	images: Record<'fixed_height' | 'fixed_height_small', { url: string }>;
}
interface Answer { data: Gif[] }

/** The part of GIPHY's own program that is used here. */
export interface GifClient {
	trending(options: typeof PAGE): Promise<Answer>;
	search(words: string, options: typeof PAGE): Promise<Answer>;
}

/** `openClient` loads that program, when the first question needs it. */
export function createGifFeed(openClient: () => Promise<GifClient>) {
	const { subscribe, set, update } = writable<{ gifs: Gif[]; state: 'loading' | 'ready' | 'error' }>({ gifs: [], state: 'loading' });
	let client: Promise<GifClient> | null = null;
	let newest = 0;
	let pause: ReturnType<typeof setTimeout> | undefined;

	/** One that did not load is not kept: the next question fetches it again. */
	const opened = () => (client ??= openClient().catch((error) => { client = null; throw error; }));

	/** From here on every answer still under way comes too late. */
	function begin(): number {
		clearTimeout(pause);
		return ++newest;
	}

	/** The last GIFs stay while the next ones load; an old failure does not. */
	const loading = () => update(({ gifs }) => ({ gifs, state: 'loading' }));

	async function ask(words: string): Promise<void> {
		const question = begin();
		loading();
		try {
			const giphy = await opened();
			// Somebody typed on while the program loaded: only their last words are asked.
			if (question !== newest) return;
			const { data } = await (words.trim() ? giphy.search(words.trim(), PAGE) : giphy.trending(PAGE));
			if (question === newest) set({ gifs: data, state: 'ready' });
		} catch (error) {
			if (question !== newest) return;
			console.error('GIFs did not load:', error);
			set({ gifs: [], state: 'error' });
		}
	}

	return {
		subscribe,
		ask,
		/** The words of somebody who may still be typing: asked when they pause. */
		typed(words: string): void {
			begin();
			loading();
			pause = setTimeout(() => void ask(words), TYPING_PAUSE);
		},
		/** The picker closed. */
		stop(): void {
			begin();
		}
	};
}
