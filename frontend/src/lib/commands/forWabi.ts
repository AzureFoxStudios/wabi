import { isForABot, type BotCommand } from '$lib/botCommands';
import { readPollCommand } from '$lib/polls/block';
import { readRoomLine } from './roomCommands';
import { readSettingsCommand } from './settingsCommands';

/**
 * A line that asks Wabi for something, and not one for the people or the bots in the room. It never goes out beside a GIF, a photo or a recording.
 * `/poll` comes first and is always Wabi's, whatever a bot calls its own commands. After that a bot's command is a message, also where it looks like a slip for one of Wabi's.
 */
export const isForWabi = (typed: string, staff: boolean, bots: readonly BotCommand[] = []): boolean =>
	Boolean(readPollCommand(typed) || (!isForABot(typed, bots) && (readSettingsCommand(typed) || readRoomLine(typed, staff))));
