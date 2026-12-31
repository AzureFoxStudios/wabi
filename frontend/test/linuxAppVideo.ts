/**
 * The <video> of the Linux app, as WebKitGTK 2.54 and newer make it: its player comes a moment after the stream was
 * set. When the video is muted by then and nobody sees it yet, the player sleeps, and one that plays a stream is never
 * woken up. Measured with 2.54.5; the lines are in `MediaPlayerPrivateGStreamer.cpp` (managePlayerSuspend).
 */
export class LinuxAppVideo extends EventTarget {
	muted = false;
	playsInline = false;
	/** One for each player: whether it shows pictures. */
	readonly players: { stream: unknown; awake: boolean }[] = [];
	private stream: unknown = null;
	private due: ReturnType<typeof setTimeout> | undefined;

	get srcObject(): unknown { return this.stream; }
	set srcObject(stream: unknown) {
		this.stream = stream;
		clearTimeout(this.due);
		if (stream) this.due = setTimeout(() => {
			this.players.push({ stream, awake: !this.muted });
			setTimeout(() => this.dispatchEvent(new Event('loadstart')));
		});
	}
	async play(): Promise<void> {}
}

const LINUX_APP = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/60.5 Safari/605.1.15';
const CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36';

/** Runs as if in the Linux app, or in Chrome. */
export async function inBrowser(which: 'the Linux app' | 'Chrome', run: () => Promise<void>): Promise<void> {
	const before = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
	Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: which === 'Chrome' ? CHROME : LINUX_APP } });
	try { await run(); } finally {
		if (before) Object.defineProperty(globalThis, 'navigator', before);
		else delete (globalThis as { navigator?: unknown }).navigator;
	}
}

/** Until what is due by now has happened. */
export const aMoment = (): Promise<void> => new Promise((done) => setTimeout(done, 5));
