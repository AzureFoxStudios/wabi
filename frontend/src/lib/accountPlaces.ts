import { NO_ROOM_YET, _updatePinnedChannels, channels, currentChannel } from './channelStore';
import {
	centerDmChannelId, centerDmOtherUser, centerGroupChannel, dmOtherUser, pinnedDmChannelId, pinnedDmOtherUser,
	selectedDmChannelId, selectedGroupChannel
} from './layoutStoreStates';

/**
 * Somebody signed out. The names of their rooms and of the people they write with must not stay
 * for whoever signs in next on this device: the list of that person can take a while to come.
 */
export function forgetAccountPlaces(): void {
	channels.set([]);
	_updatePinnedChannels();
	currentChannel.set(NO_ROOM_YET);
	for (const store of [selectedDmChannelId, centerDmChannelId, pinnedDmChannelId]) store.set(null);
	for (const store of [dmOtherUser, centerDmOtherUser, pinnedDmOtherUser]) store.set(null);
	for (const store of [selectedGroupChannel, centerGroupChannel]) store.set(null);
}
