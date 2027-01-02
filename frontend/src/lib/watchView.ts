import { writable } from 'svelte/store';
import { currentChannel } from './socket';

/** Watch is a view of the current channel, like Calls. */
export const watchViewOpen = writable(false);

let watchViewOpenNow = false;
watchViewOpen.subscribe((open) => {
	watchViewOpenNow = open;
});
let lastChannelKey: string | null = null;
currentChannel.subscribe((channelKey) => {
	if (watchViewOpenNow && lastChannelKey !== null && channelKey !== lastChannelKey) {
		watchViewOpen.set(false);
	}
	lastChannelKey = channelKey;
});
