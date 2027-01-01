import { addMessages } from 'svelte-i18n';
import type { MessageTree } from '$lib/i18n/packs';
import english from '$lib/i18n/opening/en';

/** What the story says, per language. A language without one (a pack from an add-on) tells it in English. */
const OTHERS: Record<string, () => Promise<{ default: MessageTree }>> = {
	es: () => import('$lib/i18n/opening/es'),
	th: () => import('$lib/i18n/opening/th')
};

/** The words of the story come with this page alone (door/sections.ts): nobody who signs in waits for them. */
export function storyWords(code: string): void {
	if (code === 'en') addMessages('en', english);
	// Without them the story stands there in English; the way in above it has its words already.
	else void OTHERS[code]?.().then((words) => addMessages(code, words.default)).catch(() => {});
}
