/**
 * Photos and films lose the place they were taken before they leave the device, unless this person
 * wants to keep it. The choice is per device. The work is done in `placeInFile.ts`.
 *
 * Every way a picture leaves the device calls `withoutPlace` (`photoPlace.test.ts` looks for ways
 * that don't), before encryption and before anything is measured. Files, Lore and the journal on
 * the device keep a file byte by byte: who stores something there wants it back as it was.
 */
import { get, writable } from 'svelte/store';
import { _ } from '$lib/i18n';
import { confirmAction } from '$lib/confirm';
import { takePlaceOut, type WithoutPlace } from './placeInFile';

const STORAGE_KEY = 'wabi.privacy.keepPhotoPlace';

function read(): boolean {
	try {
		return typeof localStorage === 'undefined' || localStorage.getItem(STORAGE_KEY) !== '1';
	} catch {
		return true;
	}
}

export const photoPlaceOut = writable<boolean>(read());

export function setPhotoPlaceOut(out: boolean): void {
	try {
		if (out) localStorage.removeItem(STORAGE_KEY);
		else localStorage.setItem(STORAGE_KEY, '1');
	} catch {
		/* the choice then lasts for this session only */
	}
	photoPlaceOut.set(out);
}

/** Whoever was asked chose not to send the file. Nothing went wrong. */
export class NotSent extends Error {}

/** Already looked at: chat asks before it encrypts, and the upload asks again for everybody else. */
const done = new WeakSet<File>();

/**
 * The file to send. A place it can't take out is said first; whoever then doesn't want to send it
 * ends the upload here. A file that can't be read here is sent as it is.
 */
export async function withoutPlace(file: File): Promise<File> {
	if (!get(photoPlaceOut) || done.has(file)) return file;
	let found: WithoutPlace;
	try {
		found = await takePlaceOut(file);
	} catch (error) {
		console.warn('This file could not be searched for a place:', error);
		return file;
	}
	if (found.left && !(await confirmAction({
		title: get(_)('photo_place.left_title', { values: { name: file.name } }),
		body: get(_)('photo_place.left_body'),
		confirm: get(_)('photo_place.left_send')
	}))) throw new NotSent('The file says where it was taken');
	// Another time than the original has: an upload that began with the place in it is not continued with this one.
	const sent = found.blob ? new File([found.blob], file.name, { type: file.type, lastModified: file.lastModified + 1 }) : file;
	done.add(sent);
	return sent;
}
