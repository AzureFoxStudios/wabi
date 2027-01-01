import type { ForumAttachment } from './forumStore';

/** What a forum post goes out as: the words, and under them the pictures. */
export function forumBody(text: string, pictures: ForumAttachment[]): string {
	const markdown = pictures.map((one) => `![${one.name.replace(/[\[\]\n]/g, '')}](${one.url})`).join('\n');
	return text && markdown ? `${text}\n\n${markdown}` : text || markdown;
}
