import type { Arrived } from '../media-albums/albumUploads';
import type { UploadedFileRecord } from './uploadOrchestrator';

/** An album that was asked to take a file in, by its name. */
export interface InAlbum {
	name: string;
	/** The caption and the cover it lies there with. Null: nobody heard whether it does. */
	wish: string | null;
	/** Its entry there, once the server has said which one that is. */
	entry?: number;
	/** The server did not let them take it out, and the message waited for them once. */
	told?: boolean;
}

/** A file that is on the server, though the message it went up for may never have been sent. */
export interface Up extends Arrived {
	upload: UploadedFileRecord & { mimeType: string | null };
	/** Server, account and room it went up for. */
	room: string;
	/** Whether its place was taken out first. */
	placeOut: boolean;
	/** The copy of before, when it had to go up once more. It may lie in an album. */
	before?: Up;
	/** With its small copy, if it gets one. */
	whole: boolean;
	albums: Map<number, InAlbum>;
	/** The new album that was asked for. Without an `id` nobody heard whether it was made. `shown`: the message box goes on with it, so from then on somebody chooses. */
	album?: { name: string; id?: number; shown?: boolean };
}

/**
 * By the file as it was chosen. Another press of send goes on from here: on a weak line everything else would go up twice.
 * A file that goes along into another window is another one there, so this goes along with it (windowing/windowDrafts.ts).
 */
export const upAlready = new WeakMap<File, Up>();
