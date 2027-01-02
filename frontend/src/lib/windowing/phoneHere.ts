import { getContext, setContext } from 'svelte';
import { readable, type Readable } from 'svelte/store';
import { isMobile } from '$lib/layoutStoreStates';

const KEY = Symbol('a panel in a window of its own');
const never = readable(false);

/** For everything below: this is a window on a computer, however narrow the main one is. */
export const inPanelWindow = (): void => { setContext(KEY, never); };
/** Whether this component is on a phone. Ask while it is being made. */
export const phoneHere = (): Readable<boolean> => getContext<Readable<boolean> | undefined>(KEY) ?? isMobile;
