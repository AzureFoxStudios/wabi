/** What the card of a poll says and offers, by where it stands. */
import { beforeAll, expect, test } from 'bun:test';
import { channelMessages, ME, mine, openPage } from '../../../test/lineFixture';
import { registerSvelteServerPlugin } from '../../../test/svelteServerPlugin';
import en from '$lib/i18n/locales/en.json';

registerSvelteServerPlugin();
const { render } = await import('svelte/server');
const { closeRun, historyRun, openRun } = await import('$lib/historyRuns');
const { default: PollCard } = await import('./PollCard.svelte');
const { default: MessageReactions } = await import('$lib/components/message/MessageReactions.svelte');
const { VOTE_IDS } = await import('./block');

const SOURCE = 'When do we play?\n- Friday\n- Saturday\none answer';
const here = { channelId: 'hall', messageId: 'm1', clientMessageId: '', authorId: `user-${ME}`, canVote: true, first: true };
const card = (live = {}, source = SOURCE) => render(PollCard as never, { props: { source, live: { ...here, ...live } } } as never).body;
const asked = (source = SOURCE) => mine('m1', `\`\`\`poll\n${source}\n\`\`\``, { reactions: { [VOTE_IDS[1]]: [`user-${ME}`], [VOTE_IDS[0]]: [] } });
const pressed = (html: string) => [...html.matchAll(/aria-pressed="(\w+)"/g)].map(([, yes]) => yes);
beforeAll(async () => {
	Object.assign(document.documentElement, { dataset: {} });
	Object.assign(window, { matchMedia: () => ({ matches: false, addEventListener() {} }) });
	await openPage();
});

test('a poll far back counts its votes, and its maker can change it', () => {
	const key = historyRun('hall');
	openRun(key);
	channelMessages.set({ hall: [mine('m9', 'the latest')], [key]: [asked()] });
	const html = card();
	expect(html).toContain(en.poll.voted_one);
	expect(pressed(html)).toEqual(['false', 'true']);
	expect(html).toContain(en.poll.change);
	closeRun(key);
});

test('without its message, as in the Reader, it tells nothing about votes and takes none', () => {
	channelMessages.set({ hall: [] });
	for (const html of [card(), card({ channelId: '', messageId: '', authorId: '', canVote: false }), card({ messageId: '' }, `${SOURCE}\nends: 2026-01-01T20:00Z`)]) {
		expect(html).toContain('When do we play?');
		expect(pressed(html)).toEqual([]);
		expect(html).not.toContain('poll__bar');
		expect(html).not.toMatch(/voted|Show results|Change poll/);
	}
});

test('nobody votes without the right to, in a second poll of a message, or after the end', () => {
	channelMessages.set({ hall: [asked()] });
	expect(pressed(card())).toHaveLength(2);
	expect(card()).toContain(en.poll.who_sees);
	expect(pressed(card({ canVote: false }))).toEqual([]);
	expect(card({ canVote: false })).toContain(en.poll.voted_one);
	expect(pressed(card({ first: false }))).toEqual([]);
	expect(card({ first: false })).not.toContain(en.poll.voted_one);
	const ended = `${SOURCE}\nends: 2026-01-01T20:00Z`;
	channelMessages.set({ hall: [asked(ended)] });
	expect(pressed(card({}, ended))).toEqual([]);
	expect(card({}, ended)).toContain(en.poll.ended);
});

test('under a poll stand the reactions that are no votes, also a number behind its last answer', () => {
	const reactions = (text: string) => [...render(MessageReactions as never, { props: {
		message: { ...asked(), text, reactions: { [VOTE_IDS[0]]: ['user-9'], [VOTE_IDS[1]]: ['user-9'], [VOTE_IDS[6]]: ['user-9'], '1F44D': ['user-9'] } },
		currentUser: null, emojis: [], onToggleReaction() {}
	} } as never).body.matchAll(/w-react__emoji[^>]*>([^<]+)</g)].map(([, sign]) => sign);
	expect(reactions(asked().text)).toEqual(['7️⃣', '👍']);
	expect(reactions('Soup?')).toHaveLength(4);
	// Four blanks in, Markdown draws code and no card.
	expect(reactions(asked().text.replaceAll(/^/gm, '    '))).toHaveLength(4);
});
