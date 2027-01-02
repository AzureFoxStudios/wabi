import { addMessages } from 'svelte-i18n';
import type { MessageTree } from '$lib/i18n/packs';
import english from '$lib/i18n/first/en';

addMessages('en', english);
/** What these pages say, per language. A language without one (a pack from an add-on) says it in English. */
const OTHERS: Record<string, () => Promise<{ default: MessageTree }>> = {
	es: () => import('$lib/i18n/first/es'),
	th: () => import('$lib/i18n/first/th')
};

/** The words come with these pages alone (door/sections.ts): nobody who signs in waits for them. */
export async function firstWords(code: string): Promise<void> {
	// Without them the pages stand there in English, which works too.
	await OTHERS[code]?.().then((words) => addMessages(code, words.default)).catch(() => {});
}
