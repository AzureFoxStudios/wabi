import { runsOf } from '$lib/historyRuns';
import type { Message } from '$lib/socket-types';

export interface PollWhere {
	channelId: string;
	messageId: string;
	clientMessageId: string;
	authorId: string;
	canVote: boolean;
	first: boolean;
}

/** Live numbers of the message a card belongs to. show.ts writes them; the card reads them. */
export class PollLive implements PollWhere {
	channelId = $state('');
	messageId = $state('');
	clientMessageId = $state('');
	authorId = $state('');
	canVote = $state(false);
	first = $state(false);

	constructor(init: PollWhere) {
		this.set(init);
	}

	set(init: PollWhere): void {
		this.channelId = init.channelId;
		this.messageId = init.messageId;
		this.clientMessageId = init.clientMessageId;
		this.authorId = init.authorId;
		this.canVote = init.canVote;
		this.first = init.first;
	}
}

/**
 * The message of a card, from whichever view holds it: one further back is not in the latest end of its room. A card
 * can be drawn before the message has its number from the server, so either of its two names will do.
 */
export function rowOfPoll(state: Record<string, Message[]>, { channelId, messageId, clientMessageId }: Pick<PollWhere, 'channelId' | 'messageId' | 'clientMessageId'>): Message | undefined {
	const names = [messageId, clientMessageId].filter(Boolean);
	if (!names.length) return undefined;
	for (const key of runsOf(channelId)) {
		const row = state[key]?.find(({ id, clientMessageId: client }) => names.includes(id) || Boolean(client && names.includes(client)));
		if (row) return row;
	}
	return undefined;
}
