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

export class DesktopRecordingFile {
	private work: Promise<unknown> = Promise.resolve();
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

	add(piece: Blob): void {
		this.work = this.work.then(async () => {
			if (this.failure) return;
			await invoke('call_recording_append', { id: this.id, piece: base64(new Uint8Array(await piece.arrayBuffer())) });
		}).catch((error) => { this.failure ??= error; this.onfailure(); });
	}

	/** Whether the whole recording is in the file. `fill` overwrites a few bytes near its start: its length, known only now. */
	async end(keep = true, fill: { at: number; bytes: Uint8Array } | null = null): Promise<boolean> {
		await this.work;
		try { await invoke('call_recording_end', { id: this.id, keep, fill: fill && { at: fill.at, bytes: [...fill.bytes] } }); } catch (error) { this.failure ??= error; }
		if (this.failure) console.warn('[CallRecording] the file in the recordings folder is not whole:', this.failure);
		return !this.failure;
	}
}
