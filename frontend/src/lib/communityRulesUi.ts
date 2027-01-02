import { writable } from 'svelte/store';

export const communityRulesOpen = writable(false);
export const communityRulesAvailable = writable(false);
/** The owner is still building the server: nobody reads them the rules they're writing. */
export const communityRulesWait = writable(false);
