/**
 * Automations of a project: when something happens, one card is made. The server decides who may turn
 * one on and does the work; this holds the shapes, the requests, and the small sums a form needs.
 */
import { plainUploadText } from '$lib/fileLinks/uploadLinks';
import { ArrivedBefore, idOf, sameWords, sendChange, sendNew, WorkflowError } from './projectRefusal';
import { cardNow } from './projectCardApi';
import { ask } from './projectWorkflow';

export const TRIGGERS = ['schedule', 'form', 'card_finished', 'card_ready', 'card_due', 'review_approved', 'review_changes_requested', 'decision_agreed'] as const;
export type TriggerKind = (typeof TRIGGERS)[number];
export interface FormQuestion { label: string; required: boolean }
export type RuleTrigger =
	| { kind: 'schedule'; weekdays: number[]; minuteOfDay: number; utcOffsetMinutes: number }
	| { kind: 'card_finished'; titleHas: string }
	| { kind: 'card_due'; daysBefore: number }
	| { kind: 'form'; questions: FormQuestion[] }
	| { kind: 'card_ready' | 'review_approved' | 'review_changes_requested' | 'decision_agreed' };
export interface RuleCard { title: string; description: string; priority: string; assigneeUserId: number | null; dueInDays: number | null }
export interface RuleRun { cause: string; atMicros: number; outcome: 'made' | 'too_many' | 'no_right'; taskId: string | null; title: string; byUserId: number | null }
export interface Rule {
	ruleId: string; name: string; state: 'suggested' | 'on' | 'off' | 'deleted'; trigger: RuleTrigger; card: RuleCard;
	madeByUserId: number; madeByAi: boolean; turnedOnByUserId: number | null; runs: RuleRun[]; revision: number;
}
export type RuleWords = { name: string; trigger: RuleTrigger; card: RuleCard };

/** What the server takes: questions in a form and characters in one, and all answers together on one card. */
export const MOST_QUESTIONS = 20, QUESTION_LENGTH = 200, ANSWERS_LENGTH = 32_000;
/** These answers as the server puts them on a card. */
const answersText = (rule: Rule, answers: string[]): string => {
	const questions = rule.trigger.kind === 'form' ? rule.trigger.questions : [];
	return answers.flatMap((answer, index) => (answer.trim() ? [`**${questions[index]?.label ?? ''}**\n${answer.trim()}`] : [])).join('\n\n');
};
/** How much the card made from these answers would hold, its own text included. */
export const answersLength = (rule: Rule, answers: string[]): number => [...[rule.card.description, answersText(rule, answers)].filter(Boolean).join('\n\n')].length;
/** The card says these answers, and no others. It is made as the server makes it (project_rules.rs): a long text goes on in the notes. */
export const answersHold = (rule: Rule, card: { description: string; notes: string }, answers: string[]): boolean => {
	const first = answers.find((answer) => answer.trim())?.trim().split('\n')[0] ?? '';
	const all = plainUploadText([rule.card.description.replaceAll('{title}', () => first), answersText(rule, answers)].filter(Boolean).join('\n\n'));
	return all.startsWith(card.description) && all.slice(card.description.length).trimStart() === card.notes;
};

const at = (rule: Rule) => `automations/${encodeURIComponent(rule.ruleId)}`;
export const fetchRules = async (channelId: string) => (await ask<{ automations: Rule[] }>(channelId, 'automations')).automations;
export const ruleNow = async (channelId: string, id: string) => (await fetchRules(channelId)).find((one) => one.ruleId === id);
export const ruleHolds = (rule: Rule, words: RuleWords) => sameWords([rule.name, rule.trigger, rule.card], [words.name, words.trigger, words.card]);

export const createRule = (channelId: string, operationId: string, words: RuleWords, correct = true): Promise<Rule> => sendNew(
	correct,
	async () => {
		const made = await ask<Rule>(channelId, 'automations', { operationId, ...words, turnOn: true });
		// It arrived the first time, and somebody has removed it since.
		if (made.state === 'deleted') throw new ArrivedBefore();
		return made;
	},
	() => ruleNow(channelId, idOf('rule', operationId)),
	(there) => ruleHolds(there, words),
	// Nobody has touched it since: it takes the newer words.
	async (there) => (there.revision === 1 ? changeRule(channelId, there, 'on', words) : null)
);
export const ruleChanged = (now: Rule, revision: number, words: RuleWords): boolean => now.revision === revision + 1 && ruleHolds(now, words);
/** What the answers sent under this number made. */
export const answersRun = (rule: Rule, operationId: string): RuleRun | undefined =>
	rule.runs.find((run) => run.cause === `form:${operationId.replaceAll('-', '').toLowerCase()}` && run.outcome === 'made');
export const changeRule = (channelId: string, rule: Rule, state: Rule['state'], words?: RuleWords): Promise<Rule> => sendChange(
	() => ask<Rule>(channelId, at(rule), { expectedRevision: rule.revision, state, ...words }, 'PUT'),
	// A deleted one is not in the list any more, and that is what was asked.
	async () => await ruleNow(channelId, rule.ruleId) ?? (state === 'deleted' ? { ...rule, state } : null),
	(now) => now.state === state && (!words || ruleChanged(now, rule.revision, words))
);
/** `unsure`: other answers went out under this number before, and nobody knows whether they arrived. */
export async function fillIn(channelId: string, rule: Rule, operationId: string, answers: string[], unsure = false): Promise<Rule> {
	if (unsure) {
		// The server compares the answers with the card they made. Once somebody has changed that card it can't, and says yes to any.
		const there = await ruleNow(channelId, rule.ruleId), run = there && answersRun(there, operationId);
		if (run && (!run.taskId || (await cardNow(channelId, run.taskId))?.revision !== 1)) throw new ArrivedBefore();
	}
	try { return await ask<Rule>(channelId, `${at(rule)}/form`, { operationId, expectedRevision: rule.revision, answers }); }
	catch (cause) {
		// project_rules.rs says it in these words: the first try arrived, and these answers are others.
		if (cause instanceof WorkflowError && cause.status === 409 && /sent before/.test(String(cause.answer?.error))) throw new ArrivedBefore();
		throw cause;
	}
}

/** `08:05` as minutes of the day, or `null`. */
export function minutesOf(time: string): number | null {
	const found = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(time.trim());
	return found ? Number(found[1]) * 60 + Number(found[2]) : null;
}
export const timeOf = (minutes: number): string => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
/** Names of the days from Monday on, in the reader's language. The third of January 2000 was a Monday. */
export const dayNames = (locale: string | undefined, style: 'short' | 'long' = 'short'): string[] =>
	Array.from({ length: 7 }, (_day, index) => new Intl.DateTimeFormat(locale, { weekday: style, timeZone: 'UTC' }).format(Date.UTC(2000, 0, 3 + index)));

/** One question a line; a star at the end means that it has to be answered. */
export const questionsFrom = (text: string): FormQuestion[] => text.split('\n').map((line) => line.trim()).filter(Boolean)
	.map((line) => ({ label: line.replace(/\s*\*+$/, ''), required: /\*$/.test(line) })).filter((question) => question.label);
export const questionsText = (questions: FormQuestion[]): string => questions.map((question) => question.label + (question.required ? ' *' : '')).join('\n');
