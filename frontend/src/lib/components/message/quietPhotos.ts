/**
 * Loading the photos of an encrypted chat behind their small copies.
 *
 * The list shows a small copy first. Were the photo asked for only when somebody opens it, whoever
 * runs the server could tell who opens which photo, and when. So every photo whose copy is shown is
 * loaded, opened or not, and in an order that opening one does not change.
 *
 * Copies go first, and only a few photos load at a time, so that a photo does not hold up the copies.
 * The one that came last goes first: that is where somebody is reading.
 */
const AT_ONCE = 2;
/** A copy that takes longer than this no longer holds the photos up. */
const COPY_MS = 5_000;
/** After a photo did not load, it is tried again after these pauses, whether somebody opened it or not. */
const AGAIN_MS = [5_000, 30_000, 120_000];

type Waiting = { wanted: () => boolean; run: () => Promise<void>; dropped: () => void };
const waiting: Waiting[] = [];
let copies = 0;
let loading = 0;

function next(): void {
	while (copies === 0 && loading < AT_ONCE && waiting.length) {
		const photo = waiting.pop()!;
		if (!photo.wanted()) { photo.dropped(); continue; }
		loading += 1;
		void photo.run().finally(() => { loading -= 1; next(); });
	}
}

/** Load a small copy. Photos wait meanwhile. */
export async function loadCopy<T>(load: () => Promise<T>, longest = COPY_MS): Promise<T> {
	copies += 1;
	let held = true;
	const release = () => { if (held) { held = false; copies -= 1; next(); } };
	const timer = setTimeout(release, longest);
	try {
		return await load();
	} finally {
		clearTimeout(timer);
		// After the caller has shown the copy and put its photo in line.
		setTimeout(release, 0);
	}
}

/**
 * Load a photo when its turn comes. The answer is whether the first try worked, and false once it is
 * not `wanted` any more. `load` says true when done, false to try again later, null when a new try
 * would change nothing: the server refused, or this device cannot decrypt it.
 */
export function loadQuietly(load: () => Promise<boolean | null>, wanted: () => boolean, pauses = AGAIN_MS): Promise<boolean> {
	return new Promise((settled) => {
		let tries = 0;
		const line = () => {
			waiting.push({
				wanted,
				dropped: () => settled(false),
				run: async () => {
					const done = await load().catch(() => false);
					settled(done === true);
					if (done === false && tries < pauses.length) setTimeout(line, pauses[tries++]);
				}
			});
			next();
		};
		line();
	});
}
