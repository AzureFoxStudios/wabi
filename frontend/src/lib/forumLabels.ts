/**
 * Labels on threads. A thread carries as many as fit it: they are kept as its category (the first
 * one) and its tags, so threads from before labels show theirs, and an older Wabi shows ours.
 */
import type { ForumPost } from './forumStore';

export interface ForumLabel {
	name: string;
	/** What staff wrote it is for; '' when nobody did. */
	about: string;
}

export interface CountedLabel extends ForumLabel {
	count: number;
}

export const MAX_THREAD_LABELS = 5;
/** Offered in a new thread while staff set no labels for the forum. */
export const SUGGESTED_LABELS = ['General', 'Bug', 'Feature', 'Discussion'];

const tidy = (name: string) => name.trim().replace(/\s+/g, ' ');
const key = (name: string) => tidy(name).toLowerCase();

/** Without empty ones and without a name twice; "bug" and "Bug" are one label. */
export function uniqueLabels(names: readonly string[]): string[] {
	const seen = new Map<string, string>();
	for (const name of names) if (tidy(name) && !seen.has(key(name))) seen.set(key(name), tidy(name));
	return [...seen.values()];
}

export function sameLabel(a: string, b: string): boolean {
	return key(a) === key(b);
}

export function labelsOf(thread: Pick<ForumPost, 'category' | 'tags'>): string[] {
	return uniqueLabels([thread.category ?? '', ...thread.tags]);
}

/** How a thread's labels are saved. An empty category takes the old one away. */
export function labelsAsSaved(labels: readonly string[]): { category: string; tags: string[] } {
	const [category = '', ...tags] = uniqueLabels(labels);
	return { category, tags };
}

/** The forum's labels in the order staff put them, then others that threads carry, the most used first. */
export function countLabels(set: readonly ForumLabel[], threads: readonly Pick<ForumPost, 'category' | 'tags'>[]): CountedLabel[] {
	const all = new Map<string, CountedLabel>();
	for (const label of set) if (key(label.name) && !all.has(key(label.name))) all.set(key(label.name), { name: tidy(label.name), about: label.about, count: 0 });
	const known = all.size;
	for (const thread of threads) {
		for (const name of labelsOf(thread)) {
			const label = all.get(key(name)) ?? { name, about: '', count: 0 };
			label.count += 1;
			all.set(key(name), label);
		}
	}
	const labels = [...all.values()];
	return [...labels.slice(0, known), ...labels.slice(known).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))];
}

/** Two labels chosen: threads that carry both. */
export function hasLabels(thread: Pick<ForumPost, 'category' | 'tags'>, chosen: readonly string[]): boolean {
	const labels = labelsOf(thread);
	return chosen.every((name) => labels.some((label) => sameLabel(label, name)));
}

const COLORS = ['#e0705f', '#d6a04a', '#a8b545', '#58b07a', '#45b0b5', '#5f9ce0', '#9a86e6', '#d87fb8'];

/** The same name has the same colour for everybody. Pass it through `inkFor`, never paint it raw. */
export function labelColor(name: string): string {
	let hash = 0;
	for (const char of key(name)) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
	return COLORS[hash % COLORS.length];
}
