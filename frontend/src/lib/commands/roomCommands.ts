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
/** `/poll` is read before this (forWabi.ts), and "/polls are open" is no slip for it. */
const NAMES = new Map<string, string>([
	...COMMANDS.filter(({ name }) => name !== 'poll').map(({ name }): [string, string] => [name, name]),
	...COMMANDS.flatMap(({ name, aliases = [] }) => aliases.map((alias): [string, string] => [alias, name])),
	...Object.entries(UNLISTED)
]);

/** One slip of the finger: a letter wrong, missing, too many, or two swapped. In a short name only a doubled or a swapped one: "/say" is not "/pay". */
function oneSlip(typed: string, known: string): boolean {
	if (typed === known || known.length < 2) return false;
	let same = 0;
	while (same < typed.length && typed[same] === known[same]) same++;
	const rest = (left: number, right: number) => typed.slice(same + left) === known.slice(same + right);
	if (typed[same] === known[same + 1] && typed[same + 1] === known[same] && rest(2, 2)) return true;
	if (known.length < 4) return rest(1, 0) && typed[same] === typed[same - 1];
	return typed.length >= 4 && (rest(1, 1) || rest(1, 0) || rest(0, 1));
}

/** What the line asks Wabi for; null when it is a message. Only `staff` are reminded of the commands of the staff. */
export function readRoomLine(input: string, staff = false): RoomLine | null {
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
	const near = name ? undefined : [...NAMES.keys()].find((known) => (staff || !Object.hasOwn(UNLISTED, known)) && oneSlip(typed, known));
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

/**
 * "/pay 12,50 pizza": the amount, as it was typed, and what it is for. A number with the sign of a
 * currency is the amount wherever it stands ("for 2 pizzas 10€"); without one the first number is.
 */
export function readPayWords(rest: string): { amountInput: string; description: string } {
	const words = rest
		// "1 250,50" is one number, "5 100 roses" may be two.
		.replace(/\b[1-9]\d{0,2}(?:\s\d{3})+(?=[.,]\d{1,2}(?!\d))/g, (number) => number.replace(/\s/g, ''))
		// The sign behind a number first: in "10 € 2 pizzas" it is not the sign of the pizzas.
		.replace(/(\d)\s+(\p{Sc})(?=\s|$)/gu, '$1$2').replace(/(^|\s)(\p{Sc})\s+(?=\d)/gu, '$1$2')
		.split(/\s+/).filter(Boolean);
	const numbers = words.map((word) => /^\p{Sc}?[.,]?\d(?:[\d.,'’]*\d)?\p{Sc}?(?=[.,;:!?]*$)/u.exec(word)?.[0]);
	const signed = numbers.findIndex((number) => /\p{Sc}/u.test(number ?? ''));
	const at = signed < 0 ? numbers.findIndex(Boolean) : signed;
	return { amountInput: numbers[at] ?? '', description: words.filter((_, index) => index !== at).join(' ') };
}

/** "/search -by mira" is the older way to write "by:mira". */
export const readSearchWords = (rest: string): string => rest.replace(/(^|\s)-(by|has)\s+("[^"]*"|\S+)/gi, '$1$2:$3');

/** Why a command did nothing, in words for the person who typed it. Their line stays in the field. */
export class CommandRefusal extends Error {}
