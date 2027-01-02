/** Live numbers of the message a card belongs to. show.ts writes them; the card reads them. */
export class PollLive {
	channelId = $state('');
	messageId = $state('');
	clientMessageId = $state('');
	authorId = $state('');
	canVote = $state(false);
	first = $state(false);

	constructor(init: {
		channelId: string;
		messageId: string;
		clientMessageId: string;
		authorId: string;
		canVote: boolean;
		first: boolean;
	}) {
		this.set(init);
	}

	set(init: {
		channelId: string;
		messageId: string;
		clientMessageId: string;
		authorId: string;
		canVote: boolean;
		first: boolean;
	}): void {
		this.channelId = init.channelId;
		this.messageId = init.messageId;
		this.clientMessageId = init.clientMessageId;
		this.authorId = init.authorId;
		this.canVote = init.canVote;
		this.first = init.first;
	}
}

export function makePollLive(init: ConstructorParameters<typeof PollLive>[0]): PollLive {
	return new PollLive(init);
}
