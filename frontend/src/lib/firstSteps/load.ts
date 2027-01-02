import { withRetries, withStyles } from '$lib/withRetries';

/** The set-up of a new server with its words. Only a server nobody owns asks for it, so nobody else waits for it. */
export const loadFirstSteps = (language: string) => withRetries(() => withStyles(async () => {
	const [pages, words] = await Promise.all([import('./FirstSteps.svelte'), import('./words')]);
	await words.firstWords(language);
	return pages.default;
}));
