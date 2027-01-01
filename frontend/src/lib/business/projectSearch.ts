/** Search in a project, or in every room this person is in. The server reads and checks; this asks and shows. */
import { ask } from './projectWorkflow';

export const HIT_KINDS = ['card', 'decision', 'review', 'page', 'post', 'message', 'file'] as const;
export type HitKind = (typeof HIT_KINDS)[number];
export interface Hit {
	kind: HitKind; roomId: string; roomName: string; id: string; threadId?: string; title: string; snippet: string;
	/** Status of a card, state of a decision or review, `spoiler`, or `message` for a file sent in chat. */
	state?: string; link?: string;
	/** The server took its name and its words out: whoever wants to see it presses on it in its room. */
	covered?: boolean;
	/** A picture in the gallery of that room. */
	workId?: string;
	authorUserId: number | null; atMicros: number;
}
export interface Found { items: Hit[]; total: number; roomsSearched: number; messagesRead: number; olderMessagesNotRead: boolean }
export const SEARCH_SPANS = ['any', 'week', 'month', 'quarter', 'year'] as const;
export type SearchSpan = (typeof SEARCH_SPANS)[number];
const DAYS: Record<SearchSpan, number> = { any: 0, week: 7, month: 31, quarter: 92, year: 366 };

export function searchPath(query: string, kind: string, span: SearchSpan, everywhere: boolean, now: number): string {
	const wanted = new URLSearchParams({ q: query.trim() });
	if (kind) wanted.set('kind', kind);
	if (DAYS[span]) wanted.set('sinceMicros', String((now - DAYS[span] * 86_400_000) * 1000));
	if (everywhere) wanted.set('everywhere', 'true');
	return `search?${wanted}`;
}
export const findIn = (channelId: string, path: string) => ask<Found>(channelId, path);
export const longEnough = (query: string): boolean => query.replace(/\s+/g, '').length >= 2 && query.trim().split(/\s+/).length <= 12;

/** The text cut at the words that were found, so a page can mark them without writing HTML. */
export function marked(text: string, query: string): { text: string; hit: boolean }[] {
	const words = query.trim().split(/\s+/).filter(Boolean).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
	if (!words.length || !text) return text ? [{ text, hit: false }] : [];
	return text.split(new RegExp(`(${words.join('|')})`, 'giu')).map((part, index) => ({ text: part, hit: index % 2 === 1 })).filter((part) => part.text);
}
