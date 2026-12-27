/** Which upload animation this device uses. Kept here only: no account, no server. */
import { writable } from 'svelte/store';
import { arrivalKind, type ArrivalKind } from './kinds';

export const ARRIVAL_KEY = 'wabi.uploadArrival';

export function storedArrival(): ArrivalKind {
	try {
		return arrivalKind(localStorage.getItem(ARRIVAL_KEY));
	} catch {
		return arrivalKind(null);
	}
}

export const uploadArrival = writable<ArrivalKind>(storedArrival());

export function chooseArrival(kind: ArrivalKind): void {
	uploadArrival.set(kind);
	try {
		localStorage.setItem(ARRIVAL_KEY, kind);
	} catch {
		/* Full or closed storage: the choice holds until the page is closed. */
	}
}
