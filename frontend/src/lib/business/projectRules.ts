/**
 * Automations of a project: when something happens, one card is made. The server decides who may turn
 * one on and does the work; this holds the shapes, the requests, and the small sums a form needs.
 */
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

const at = (rule: Rule) => `automations/${encodeURIComponent(rule.ruleId)}`;
export const fetchRules = async (channelId: string) => (await ask<{ automations: Rule[] }>(channelId, 'automations')).automations;
export const createRule = (channelId: string, operationId: string, words: RuleWords) => ask<Rule>(channelId, 'automations', { operationId, ...words, turnOn: true });
export const changeRule = (channelId: string, rule: Rule, state: Rule['state'], words?: RuleWords) => ask<Rule>(channelId, at(rule), { expectedRevision: rule.revision, state, ...words }, 'PUT');
export const fillIn = (channelId: string, rule: Rule, operationId: string, answers: string[]) => ask<Rule>(channelId, `${at(rule)}/form`, { operationId, expectedRevision: rule.revision, answers });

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
