/** The desktop app's side of a call recording (src-tauri/src/recording.rs): a file that grows while the call goes on. */
import { invoke } from '@tauri-apps/api/core';
import { isDesktopTauri } from './tauri-platform';

function base64(bytes: Uint8Array): string {
	let binary = '';
	const chunkSize = 0x8000;
	for (let offset = 0; offset < bytes.length; offset += chunkSize) {
		binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
	}
	return btoa(binary);
}

/** So much may wait for a slow disk, in memory. Then the browser's storage alone has the recording. */
const MOST_WAITING = 100 * 1024 * 1024;
/** So long Stop waits for the disk. */
const LAST_WORDS_MS = 30_000;

export class DesktopRecordingFile {
	private work: Promise<unknown> = Promise.resolve();
	private waiting = 0;
	private failure: unknown = null;
	/** From now on the file lacks something. */
	onfailure: () => void = () => {};

	private constructor(private readonly id: number, readonly path: string) {}

	/** Null in a browser, and where the folder can't be written: then the recording is a download. */
	static async start(suggestedName: string): Promise<DesktopRecordingFile | null> {
		if (!isDesktopTauri()) return null;
		try {
			const { id, path } = await invoke<{ id: number; path: string }>('call_recording_start', { suggestedName });
			return new DesktopRecordingFile(id, path);
		} catch (error) {
			console.warn('[CallRecording] no file in the recordings folder:', error);
			return null;
		}
	}

	private fail(error: unknown): void {
		if (this.failure) return;
		this.failure = error;
		this.onfailure();
	}

	add(piece: Blob): void {
		if (this.failure) return;
		this.waiting += piece.size;
		if (this.waiting > MOST_WAITING) return this.fail(new Error('The disk is too slow.'));
		this.work = this.work.then(async () => {
			if (this.failure) return;
			await invoke('call_recording_append', { id: this.id, piece: base64(new Uint8Array(await piece.arrayBuffer())) });
		}).catch((error) => this.fail(error)).finally(() => { this.waiting -= piece.size; });
	}

	/** Whether the whole recording is in the file. `fill` overwrites a few bytes near its start: its length, known only now. */
	async end(keep = true, fill: { at: number; bytes: Uint8Array } | null = null): Promise<boolean> {
		let late: ReturnType<typeof setTimeout> | undefined;
		const ended = this.work.then(() => invoke('call_recording_end', { id: this.id, keep, fill: fill && { at: fill.at, bytes: [...fill.bytes] } })).catch((error) => this.fail(error));
		await Promise.race([ended, new Promise<void>((resolve) => { late = setTimeout(() => { this.fail(new Error('The disk does not answer.')); resolve(); }, LAST_WORDS_MS); })]);
		clearTimeout(late);
		if (this.failure) console.warn('[CallRecording] the file in the recordings folder is not whole:', this.failure);
		return !this.failure;
	}
}
