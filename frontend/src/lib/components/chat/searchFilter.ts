// The pure half of chat search. It imports types only, so tests can load it
// without the socket stores.
import type { Message } from '$lib/socket';

export function parseSearchQuery(query: string): { text: string; byUser?: string; hasTypes: string[] } {
	let byUser: string | undefined;
	const hasTypes: string[] = [];
	const text = query.replace(/(^|\s)(by|has):("(?:[^"\\]|\\.)*"|\S+)/gi, (_match, space: string, key: string, value: string) => {
		if (value.startsWith('"')) {
			try { value = JSON.parse(value); } catch { return _match; }
		}
		if (key.toLowerCase() === 'by') byUser ??= value;
		else hasTypes.push(value.toLowerCase());
		return space;
	}).trim().toLowerCase();

	return { text, byUser, hasTypes };
}

/** What fits a question. The server looks for the same in a whole room (`room_search.rs`). */
export function filterMessages(msgs: Message[], query: string, workingSetLimit: number): Message[] {
	const workingSet = msgs.length > workingSetLimit ? msgs.slice(-workingSetLimit) : msgs;
	if (!query.trim()) return workingSet;

	const { text, byUser, hasTypes } = parseSearchQuery(query);
	const hasFile = (msg: Message, ends: RegExp) => msg.type === 'file' && [msg, ...(msg.files ?? [])].some((file) => ends.test(file?.fileUrl ?? ''));

	return workingSet.filter((msg) => {
		if (byUser && msg.user.toLowerCase() !== byUser.toLowerCase()) {
			return false;
		}

		if (hasTypes.length > 0) {
			const hasMatch = hasTypes.some((type) => {
				if (type === 'image' && hasFile(msg, /\.(jpg|jpeg|png|gif|webp)$/i)) return true;
				if (type === 'video' && hasFile(msg, /\.(mp4|webm|mov)$/i)) return true;
				if (type === 'file' && msg.type === 'file') return true;
				if (type === 'link' && msg.text.match(/https?:\/\//i)) return true;
				if (type === 'gif' && msg.type === 'gif') return true;
				return false;
			});
			if (!hasMatch) return false;
		}

		// The text of a message this device cannot show is a placeholder Wabi
		// wrote, not what anyone said, so a text search never matches it.
		if (text && (msg.e2eeUnreadable || !msg.text.toLowerCase().includes(text))) {
			return false;
		}

		return true;
	});
}

/** How many results there are, in words. `more`: the room goes on below them. */
export const resultWords = (count: number, more: boolean): [string, { values: { count: number } }] =>
	[`chat.search.results_${more && count ? 'newest' : count === 1 ? 'one' : 'many'}`, { values: { count } }];
