/**
 * What a short preview may show of a message. A reply, the bar above the message field, the pinned
 * list, Activity and the lists of conversations print a few of its words outside the stream, where
 * nothing covers them. So a spoiler stays a spoiler there, and a message this device has not opened
 * yet never shows its envelope.
 */
import { isE2eeEnvelopeText } from './e2eeEnvelope';
import { tablesAsText } from './messageTables';

/** What ||marks|| hide. Code keeps its || (`a || b`), as in markdown.ts. */
const HIDDEN = /```[\s\S]*?```|`[^`\n]+`|\|\|.+?\|\|/g;

/** The words of a message for a quote or a preview. */
export function quotedWords(text: string | null | undefined): string {
	return tablesAsText((text ?? '').replace(HIDDEN, (hit) => (hit.startsWith('`') ? hit : '•••')));
}

/**
 * Asked before any words are shown: 'sealed' is not opened on this device yet, 'covered' is a
 * spoiler. `isCovered` is the value of the store of that name in spoilers.ts, handed in so that a
 * component follows it; `roomCovered` is a channel that hides everything.
 */
export function quoteState(
	message: { id: string; text?: string | null; isSpoiler?: boolean },
	isCovered: (id: string, marked: boolean, roomToo?: boolean) => boolean,
	roomCovered = false
): 'sealed' | 'covered' | 'open' {
	if (isE2eeEnvelopeText(message.text)) return 'sealed';
	return isCovered(message.id, Boolean(message.isSpoiler), roomCovered) ? 'covered' : 'open';
}
