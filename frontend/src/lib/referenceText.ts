/** What a chosen suggestion becomes in text that keeps no links of its own, such as a forum post. */
import { resolveObjectRef } from './objectRefRegistry';
import type { MentionSuggestion } from './components/chat/types';

const label = (text: string) => text.replace(/[\\[\]\n]/g, (sign) => (sign === '\n' ? ' ' : `\\${sign}`));

export function referenceText(item: MentionSuggestion, server: string): string {
	if (item.kind === 'reference_menu') return item.value;
	if (item.kind === 'channel') return `#${item.value} `;
	const base = server.replace(/\/+$/, '');
	if (item.kind === 'code') {
		const place = new URLSearchParams({ wabiNav: 'lore_file', channelId: item.channelId ?? '', path: item.path ?? '' });
		return `[${label(item.path ?? item.label)}](${base}/?${place}) `;
	}
	if (item.kind === 'wiki_page' || item.kind === 'forum_post' || item.kind === 'gallery_work') {
		const known = resolveObjectRef(item.value);
		if (/^[wfg]\/[-a-zA-Z0-9_]+$/.test(item.value) && known.status === 'unique' && known.record.id === item.targetId) return `^${item.value} `;
		// Two items of the same name, or a name in another script: the address says which one.
		return `[${label(item.sentAs ?? item.label)}](${base}/c/${item.channelId}?ref=${encodeURIComponent(`${item.kind}:${item.targetId}`)}) `;
	}
	return `@${item.value} `;
}
