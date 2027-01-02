/** Live numbers of the message a card belongs to. show.ts writes them; the card reads them. */
export interface PollLive {
	channelId: string;
	messageId: string;
	clientMessageId: string;
	authorId: string;
	canVote: boolean;
	first: boolean;
}

export function makePollLive(init: PollLive): PollLive {
	return $state({ ...init });
}
