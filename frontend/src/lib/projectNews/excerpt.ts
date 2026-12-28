/** The words of a post or a page that fit in the conversation. */
import { wikiCardExcerpt } from '../forumPreview';
import type { NewsPage, NewsPost } from './news';

export interface Excerpt { title: string; lines: string[] }

export function excerpt(thing: NewsPost | NewsPage): Excerpt {
	const text = thing.lines.map(wikiCardExcerpt).filter(Boolean);
	const title = thing.title.trim();
	// A post may have no title; its first line stands in for one.
	return { title: title || text[0] || '', lines: (title ? text : text.slice(1)).slice(0, 'threadId' in thing ? 1 : 2) };
}
