/**
 * What a line that starts with "/" means in a message field.
 *
 *   /map, /dm mira, /pay 5 pizza     something Wabi does; roomCommandRun.ts carries it out
 *   /me waves, /spoiler the end      a message, said in a certain way
 *   /shrug, /etc/hosts               a message like any other
 *
 * This file only reads what was typed. The field asks here before anything is sent, and keeps the
 * line when it looks like a slip ("/serach cats"), so that nothing meant for Wabi lands in the room.
 * The settings commands are read before these (settingsCommands.ts).
 */
import { COMMANDS } from '$lib/commands';

/** Whether words may follow the name. */
const ROOM_COMMANDS = {
	help: false, search: true, dm: true, pay: true, directions: true, pin: true, unpin: true,
	todo: false, calendar: false, journal: false, projects: false, business: false,
	mainchat: false, read: false, '3d': false, map: false, scratch: false, logout: false, delete: false
} as const satisfies Record<string, boolean>;
export type RoomCommandName = keyof typeof ROOM_COMMANDS;

/** Not in the list that opens on "/": only the staff of a server can use it. */
const UNLISTED: Record<string, RoomCommandName> = { delete: 'delete', deletemode: 'delete' };
/** Ways to say something. They need the words. */
const SAID = ['me', 'spoiler'] as const;

export interface RoomCommand { kind: 'run'; name: RoomCommandName; rest: string }
export type RoomLine = RoomCommand
	/** The line stays in the field with a word about it: `name` is the command it is or resembles. */
	| { kind: 'ask'; about: 'near' | 'no_words' | 'needs_words'; name: string; typed: string };

const LINE = /^\/([^\s/]+)(?:\s+([^]*))?$/;
const NAMES = new Map<string, string>([
	...COMMANDS.map(({ name }): [string, string] => [name, name]),
	...COMMANDS.flatMap(({ name, aliases = [] }) => aliases.map((alias): [string, string] => [alias, name])),
	...Object.entries(UNLISTED)
]);

/** One slip of the finger: a letter wrong, missing, too many, or two swapped. */
function oneSlip(a: string, b: string): boolean {
	let same = 0;
	while (same < a.length && a[same] === b[same]) same++;
	const rest = (left: number, right: number) => a.slice(same + left) === b.slice(same + right);
	return a !== b && (rest(1, 1) || rest(1, 0) || rest(0, 1) || (a[same] === b[same + 1] && a[same + 1] === b[same] && rest(2, 2)));
}

/** What the line asks Wabi for; null when it is a message. */
export function readRoomLine(input: string): RoomLine | null {
	const line = LINE.exec(input.trim());
	if (!line) return null;
	const typed = line[1].toLowerCase();
	const rest = (line[2] ?? '').trim();
	const name = NAMES.get(typed);
	if (name && (SAID as readonly string[]).includes(name)) return rest ? null : { kind: 'ask', about: 'needs_words', name, typed };
	if (name && Object.hasOwn(ROOM_COMMANDS, name)) {
		// "/home is where the heart is" is no wish to go home.
		return rest && !ROOM_COMMANDS[name as RoomCommandName]
			? { kind: 'ask', about: 'no_words', name: typed, typed }
			: { kind: 'run', name: name as RoomCommandName, rest };
	}
	// Short words are left alone: "/ops" is not a slip for "/up".
	const near = typed.length >= 4 && !name ? [...NAMES.keys()].find((known) => known.length >= 4 && oneSlip(typed, known)) : undefined;
	return near ? { kind: 'ask', about: 'near', name: near, typed } : null;
}

/** Neither italics nor a cover reaches over the end of a line, so every line gets its own. */
const dressed = (sign: string) => (words: string): string => words.split('\n').map((line) => (line.trim() ? sign + line.trim() + sign : '')).join('\n');

/**
 * "/me waves" and "/spoiler the end": the words, and how to dress them. A long message is dressed
 * part by part, or a cover would lose its end. Null for a line that is neither.
 */
export function readSaid(input: string): { words: string; dress: (words: string) => string; spoiler: boolean } | null {
	const line = LINE.exec(input.trim());
	const words = (line?.[2] ?? '').trim();
	const name = words ? NAMES.get(line![1].toLowerCase()) : undefined;
	// A star, because "@mira_" would be another name.
	if (name === 'me') return { words, dress: dressed('*'), spoiler: false };
	return name === 'spoiler' ? { words: words.replaceAll('||', ''), dress: dressed('||'), spoiler: true } : null;
}

/** "/pay 12,50 pizza": the first number is the amount, as it was typed; the rest is what it is for. */
export function readPayWords(rest: string): { amountInput: string; description: string } {
	const words = rest.split(/\s+/).filter(Boolean);
	const amount = words.findIndex((word) => /^\d+(?:[.,]\d+)?$/.test(word));
	return { amountInput: words[amount] ?? '', description: words.filter((_, index) => index !== amount).join(' ') };
}

/** "/search -by mira" is the older way to write "by:mira". */
export const readSearchWords = (rest: string): string => rest.replace(/(^|\s)-(by|has)\s+("[^"]*"|\S+)/gi, '$1$2:$3');

/** Why a command did nothing, in words for the person who typed it. Their line stays in the field. */
export class CommandRefusal extends Error {}
