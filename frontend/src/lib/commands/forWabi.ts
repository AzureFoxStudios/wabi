import { readPollCommand } from '$lib/polls/block';
import { readRoomLine } from './roomCommands';
import { readSettingsCommand } from './settingsCommands';

/**
 * A line that asks Wabi for something, and not one for the people in the room. It never goes out beside a GIF, a photo or a recording.
 * `/poll` comes first and is always Wabi's, whatever a bot calls its own commands.
 */
export const isForWabi = (typed: string, staff: boolean): boolean =>
	Boolean(readPollCommand(typed) || readSettingsCommand(typed) || readRoomLine(typed, staff));
