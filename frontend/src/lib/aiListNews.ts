/** Counts what another part of Server Center › AI changed about the AIs, so that the table reads them again. */
import { writable } from 'svelte/store';

export const aiListNews = writable(0);
