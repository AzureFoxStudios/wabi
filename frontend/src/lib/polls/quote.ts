import { pollSpots, readPoll } from './block';
import type { FilteredPiece } from '$lib/chatEnhancements';

/**
 * A message for another room, with its polls as quotes: the question and the answers, to read. People vote where it was
 * asked, and a copy would be a second poll. `pieces` tells where that was, for names that were picked in the words.
 */
export function pollsQuoted(text: string): { text: string; pieces: FilteredPiece[] } {
	const pieces: FilteredPiece[] = [];
	let out = '';
	let at = 0;
	for (const { from, to, source, lead } of pollSpots(text)) {
		const poll = lead.includes('>') ? null : readPoll(source);
		if (!poll) continue;
		// It stays in the list it stood in. Words right behind a quote would belong to it.
		const inset = lead.replace(/\S/g, ' ');
		const after = text.slice(to).match(/^[ \t\r]*\n(?=[^\n]*\S)/) ? '\n' : '';
		const quote = [poll.question, ...poll.answers.map((answer) => `- ${answer}`)].map((line) => `> ${line}`).join(`\n${inset}`) + after;
		out += text.slice(at, from) + quote;
		pieces.push({ from, to, now: quote.length });
		at = to;
	}
	return { text: out + text.slice(at), pieces };
}
