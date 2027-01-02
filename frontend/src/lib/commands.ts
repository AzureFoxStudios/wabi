import { matchRank, ranked } from './suggestions/matching';
import { brandName } from '$lib/branding';
import { isLoneAlias } from '$lib/chatEnhancements';
import { QUICK_SETTINGS, QUICK_WORDS, quickSetting, type QuickVerb } from '$lib/commands/quickSettings';
import { settingsCommandChoices } from '$lib/commands/settingsCommands';

export interface Command {
	name: string;
	description: string;
	usage: string;
	aliases?: string[];
	/** A choice after a command's name, as the list shows it ("-joker"). */
	choice?: string;
	/** Picking this row runs it; without it the row is only filled in. */
	runs?: boolean;
}

export const COMMANDS: Command[] = [
	{
		name: 'help',
		description: 'Show all available commands',
		usage: '/help',
		aliases: ['h', '?']
	},
	{
		name: 'me',
		description: 'Say what you are doing, in italics',
		usage: '/me <what you do>'
	},
	{
		name: 'spoiler',
		description: 'Send words that stay covered until somebody opens them',
		usage: '/spoiler <words>'
	},
	{
		name: 'search',
		description: 'Search messages in this channel',
		usage: '/search <words> [by:name] [has:image|video|file|link|gif]',
		aliases: ['s']
	},
	{
		name: 'dm',
		description: 'Open your private chat with somebody',
		usage: '/dm <name>',
		aliases: ['message', 'msg']
	},
	{
		name: 'poll',
		description: 'Ask the room and let everybody vote',
		usage: '/poll [question]',
		runs: true
	},
	{
		name: 'pay',
		description: 'Ask for money',
		usage: '/pay [amount] [what for]',
		aliases: ['payment']
	},
	{
		name: 'directions',
		description: 'Show yourself the way to a place',
		usage: '/directions <@place|place-slug[/poi]>',
		aliases: ['dir', 'where']
	},
	{
		name: 'pin',
		description: 'Bookmark a channel (this one if you name none)',
		usage: '/pin [channel]',
		aliases: ['p']
	},
	{
		name: 'unpin',
		description: 'Take a channel\'s bookmark away (this one\'s if you name none)',
		usage: '/unpin [channel]',
		aliases: ['up']
	},
	{
		name: 'todo',
		description: 'Open your tasks in My Planner',
		usage: '/todo',
		aliases: ['todos', 'tasks'],
		runs: true
	},
	{
		name: 'calendar',
		description: 'Open your calendar in My Planner',
		usage: '/calendar',
		aliases: ['cal', 'events'],
		runs: true
	},
	{
		name: 'journal',
		description: 'Open your journal in My Planner',
		usage: '/journal',
		aliases: ['j', 'diary'],
		runs: true
	},
	{
		name: 'projects',
		description: 'Open your own projects in My Planner',
		usage: '/projects',
		aliases: ['proj'],
		runs: true
	},
	{
		name: 'business',
		description: 'Open My Planner',
		usage: '/business',
		aliases: ['planner', 'b', 'hub'],
		runs: true
	},
	{
		name: 'mainchat',
		description: `Return to the main ${brandName} Chat`,
		usage: '/mainchat',
		aliases: ['main', 'chat', 'home'],
		runs: true
	},
	{
		name: 'read',
		description: 'Open the Reader',
		usage: '/read',
		aliases: ['reader', 'book'],
		runs: true
	},
	{
		name: '3d',
		description: 'Open the 3D viewer',
		usage: '/3d',
		aliases: ['model', 'viewport'],
		runs: true
	},
	{
		name: 'map',
		description: 'Open the map',
		usage: '/map',
		aliases: ['maps'],
		runs: true
	},
	{
		name: 'scratch',
		description: 'Open the quick scratchpad (Ctrl/Cmd+Shift+N)',
		usage: '/scratch',
		aliases: ['scratchpad', 'pad'],
		runs: true
	},
	{
		name: 'logout',
		description: 'Sign out of this server',
		usage: '/logout',
		aliases: ['signout', 'exit'],
		runs: true
	},
	{
		name: 'settings',
		description: 'Open Settings, or one of its pages',
		usage: '/settings [page]'
	},
	{
		name: 'appearance',
		description: 'Change how Wabi looks on your screen',
		usage: '/appearance [-joker]',
		aliases: ['theme', 'appearence', 'apperance']
	},
	{
		name: 'font',
		description: 'Set the size of message text',
		usage: '/font [16]'
	},
	{
		name: 'ui',
		description: 'Make all text bigger or smaller',
		usage: '/ui size [-xbig]'
	},
	...(Object.keys(QUICK_SETTINGS) as QuickVerb[]).map((name): Command => {
		const { about, example, also } = quickSetting(name);
		return { name, description: about, usage: `/${name} [${example}]`, ...(also ? { aliases: also } : {}) };
	}),
	...Object.entries(QUICK_WORDS).map(([name, { about }]): Command => ({ name, description: about, usage: `/${name}`, runs: true }))
];

export function getMatchingCommands(input: string): Command[] {
	if (!input.startsWith('/')) return [];

	const choices = settingsCommandChoices(input);
	if (choices) return choices;

	const commandName = input.slice(1).toLowerCase();
	// The person's own shortcut goes before a command of the same name, so that row would do something else.
	return ranked(COMMANDS.filter(({ name }) => !isLoneAlias(`/${name}`)), command => {
		const rank = matchRank(commandName, [command.name, ...command.aliases ?? []]);
		return rank > 1 ? Infinity : rank * 2 + Number(Boolean(commandName) && command.name !== commandName);
	});
}
