/**
 * The T3 Code chats of the signed-in person's own computer, to read and, where the person allowed
 * it on that computer, to write into. The computer brings them
 * through Wabi's server, which keeps them in memory only: names while the list is open, a text
 * while its chat is open (`/api/my-computer`). Texts are somebody's words from outside, so they are
 * shown as plain text and never as markup.
 */
import { limitWindow, type AiLimitWindow } from './aiLimits';

export type ChatDoing = 'asks' | 'working' | 'background' | 'failed' | 'finished';
export type ComputerChat = { key: string; title: string; project: string; machine: string | null; doing: ChatDoing; model: string; by: string; link: string; updatedAtMillis: number };
export type ChatMessage = { position: number; who: 'person' | 'other' | 'ai'; text: string; cut: boolean; atMillis: number };
/** What became of words that were written here. `sending` and `lost` are about the way to Wabi, the others come from there. */
export type WordsStage = 'sending' | 'lost' | 'waiting' | 'handed' | 'sent' | 'unsure' | 'refused';
export type WrittenWords = { own: string; number?: string; text: string; stage: WordsStage; why: string | null; atMillis: number; /** It is among the messages now. */ arrived?: boolean; /** An answer about it got lost, so it may have arrived. */ doubt?: boolean; /** When Wabi said that it has them. */ takenMillis?: number; /** They answer this question. */ form?: string | null; answer?: ChatAnswer };
/** An answer that is not finished: only what there is of it, and what the chat does right now. */
export type Growing = { id: number; text: string; doing: 'writing' | 'thinking' | 'command' | 'files' | 'search' | 'tool' | null };
/** What a chat asks, when it can be answered here. */
export type ChatQuestion = { id: string; text: string; options: { label: string; about: string }[]; several: boolean; least: number; must: boolean };
export type ChatForm = { id: string; questions: ChatQuestion[] };
/** By question: the options that are picked, and own words. */
export type ChatPicks = Record<string, { picked: string[]; own: string }>;
export type ChatAnswer = { form: string; answers: Record<string, string[]> };
export type OpenText = {
	key: string; gone: boolean; loaded: boolean; messages: ChatMessage[];
	/** There is more before the first one, on the computer. */
	earlier: boolean; loadingEarlier: boolean;
	/** Wabi holds as much of it as it takes. */
	full: boolean;
	question: string | null; trouble: string | null;
	reading: string | null; seen: number;
	/** Whether it may be written to from here. */
	may: boolean;
	/** Positions of messages that were written here. */
	mine: number[];
	/** Written here, and not among the messages yet. */
	words: WrittenWords[];
	growing?: Growing | null;
	form?: ChatForm | null;
};
export type ComputerState = 'connected' | 'silent' | 'away' | 'paused' | 'hidden' | 'old' | 'none';
export type ComputerData = {
	state: ComputerState; lastSeenMillis: number | null;
	list: { id: string | null; seen: number; loaded: boolean; away: string[]; more: number; chats: ComputerChat[] };
	left: { provider: string; percent: number }[];
	text: OpenText | null;
};
export const nothing = (): ComputerData => ({ state: 'away', lastSeenMillis: null, list: { id: null, seen: 0, loaded: false, away: [], more: 0, chats: [] }, left: [], text: null });

/** What the page has, so that the server gives only the rest. */
export function question(data: ComputerData, open: string | null, earlier = false): object {
	const text = data.text?.key === open ? data.text : null;
	return {
		list: { list: data.list.id, seen: data.list.seen },
		...(open ? { chat: { key: open, reading: text?.reading ?? null, seen: text?.seen ?? 0, earlier, ...(text?.growing ? { grown: { id: text.growing.id, length: [...text.growing.text].length } } : {}), ...(text?.form ? { form: text.form.id } : {}) } } : {})
	};
}

type Answer = {
	state: ComputerState; lastSeenMillis?: number | null;
	list?: { id: string; seen: number; whole: boolean; loaded: boolean; chats: ComputerChat[]; gone: string[]; away: string[]; more?: number };
	chat?: { key: string; gone: boolean; loaded: boolean; reading?: string; seen?: number; whole?: boolean; messages?: ChatMessage[]; earlier?: boolean; loadingEarlier?: boolean; full?: boolean; question?: string | null; trouble?: string | null; may?: boolean; mine?: number[]; words?: WrittenWords[]; growing?: (Growing & { from: number }) | null; form?: string | null; questions?: ChatQuestion[] | null };
	limits?: { provider: string; windows: AiLimitWindow[] }[];
};

/** Only the new piece comes. One that goes on from something this page does not have is left out, and comes whole next time. */
function grown(old: Growing | null | undefined, now: (Growing & { from: number }) | null | undefined): Growing | null {
	if (!now || (now.from > 0 && old?.id !== now.id)) return null;
	return { id: now.id, doing: now.doing, text: now.from ? [...(old?.text ?? '')].slice(0, now.from).join('') + now.text : now.text };
}
/** Puts what is new into what is there. `open`: the chat that is open now, which may be another one than when it was asked. */
export function merge(data: ComputerData, answer: Answer, open: string | null): ComputerData {
	if (answer.state === 'none' || !answer.list) return { ...nothing(), state: answer.state };
	const { list, chat } = answer;
	// Changes on top of something this page does not have any more. The next question asks for all of it.
	if (!list.whole && list.id !== data.list.id) return data;
	const chats = new Map(list.whole ? [] : data.list.chats.map((row) => [row.key, row] as const));
	for (const key of list.gone) chats.delete(key);
	for (const row of list.chats) chats.set(row.key, row);
	let text = data.text?.key === open ? data.text : null;
	if (chat && chat.key === open && !(chat.reading && !chat.whole && chat.reading !== text?.reading)) {
		if (chat.gone || !chat.reading) text = { key: chat.key, gone: chat.gone, loaded: false, messages: [], earlier: false, loadingEarlier: false, full: false, question: null, trouble: null, reading: null, seen: 0, may: false, mine: [], words: [] };
		else {
			const messages = new Map(chat.whole ? [] : (text?.messages ?? []).map((message) => [message.position, message] as const));
			for (const message of chat.messages ?? []) messages.set(message.position, message);
			text = {
				key: chat.key, gone: false, loaded: chat.loaded, messages: [...messages.values()].sort((a, b) => a.position - b.position),
				earlier: chat.earlier === true, loadingEarlier: chat.loadingEarlier === true, full: chat.full === true, question: chat.question ?? null, trouble: chat.trouble ?? null, reading: chat.reading, seen: chat.seen ?? 0,
				may: chat.may === true, mine: chat.mine ?? [], words: chat.words ?? [], growing: grown(text?.reading === chat.reading ? text?.growing : null, chat.growing),
				// The questions come once. Without them the next question here asks for them.
				form: !chat.form ? null : chat.questions ? { id: chat.form, questions: chat.questions } : text?.form?.id === chat.form ? text.form : null
			};
		}
	}
	const left = (answer.limits ?? []).flatMap(({ provider, windows }) => {
		// The week of the whole subscription, not that of one model.
		const week = windows.find((window) => { const { key, model } = limitWindow(window); return key === 'week' && !model; });
		return week?.leftPercent == null ? [] : [{ provider, percent: Math.round(week.leftPercent) }];
	});
	return { state: answer.state, lastSeenMillis: answer.lastSeenMillis ?? null, list: { id: list.id, seen: list.seen, loaded: list.loaded, away: list.away, more: list.more ?? 0, chats: [...chats.values()] }, left, text };
}

/** What was written and is not in the chat yet: as Wabi has it, and after that what has not got to Wabi. */
export function onTheWay(words: WrittenWords[], local: WrittenWords[], put_away: string[] = []): WrittenWords[] {
	const known = new Set(words.map(({ own }) => own));
	return [...words, ...local.filter(({ own }) => !known.has(own))].filter(({ own, arrived }) => !arrived && !put_away.includes(own));
}
/** Why T3 Code or the computer did not take words, if the app has a sentence for it. */
export const REASONS = ['late', 'paused', 'not_allowed', 'rights', 'asks', 'no_answer', 'away', 'too_many', 'gone', 'only_t3', 'bare'];

const given = (question: ChatQuestion, picks: ChatPicks) => {
	const { picked = [], own = '' } = picks[question.id] ?? {};
	// In the order they stand there, not in the order they were pressed.
	return [...question.options.map(({ label }) => label).filter((label) => picked.includes(label)), ...(own.trim() ? [own.trim()] : [])];
};
/** The answers, and the same in words: that is what the chat finds when it looks them up. Null while something is missing. */
export function answerOf(form: ChatForm, picks: ChatPicks): { text: string; answer: ChatAnswer } | null {
	const all = form.questions.map((question) => ({ question, answers: given(question, picks) }));
	if (!all.some(({ answers }) => answers.length)) return null;
	if (all.some(({ question, answers }) => answers.length < (answers.length || question.must ? (question.several ? question.least : 1) : 0))) return null;
	const said = all.filter(({ answers }) => answers.length);
	return {
		text: said.map(({ question, answers }) => `${question.text}\n→ ${answers.join(', ')}`).join('\n\n'),
		answer: { form: form.id, answers: Object.fromEntries(said.map(({ question, answers }) => [question.id, answers])) }
	};
}
/** One question with what is picked now. Own words and an option exclude each other where only one thing counts. */
export function pickFor(question: ChatQuestion, old: ChatPicks[string] | undefined, now: { label: string } | { own: string }): ChatPicks[string] {
	const { picked, own } = old ?? { picked: [], own: '' };
	if ('own' in now) return { picked: question.several || !now.own.trim() ? picked : [], own: now.own };
	// Pressed once more: one that may be skipped can be emptied again.
	if (!question.several) return { picked: !question.must && picked.includes(now.label) ? [] : [now.label], own: '' };
	return { picked: picked.includes(now.label) ? picked.filter((label) => label !== now.label) : [...picked, now.label], own };
}
/** An answer to this question is on its way or arrived, so nobody needs to give it again. */
export const answered = (form: ChatForm, words: WrittenWords[]): boolean => words.some((one) => one.form === form.id && !['lost', 'unsure', 'refused'].includes(one.stage));

export type ChatGroup = { id: 'needs_you' | 'working' | 'resting'; chats: ComputerChat[] };
/** Who needs the person is on top; inside a group the newest is. */
export function groups(chats: ComputerChat[], find = ''): ChatGroup[] {
	const words = find.toLowerCase().split(/\s+/).filter(Boolean);
	const shown = chats.filter((chat) => { const all = `${chat.title} ${chat.project} ${chat.machine ?? ''}`.toLowerCase(); return words.every((word) => all.includes(word)); })
		.sort((a, b) => b.updatedAtMillis - a.updatedAtMillis || a.title.localeCompare(b.title));
	const of = (id: ChatGroup['id'], ...doing: ChatDoing[]): ChatGroup => ({ id, chats: shown.filter((chat) => doing.includes(chat.doing)) });
	return [of('needs_you', 'asks'), of('working', 'working', 'background'), of('resting', 'failed', 'finished')].filter((group) => group.chats.length);
}

/**
 * What is written goes out one after another in each chat, in the order it was written. Who writes is
 * settled when it is written and not when its turn comes: somebody else may be signed in by then.
 */
export function inTurns(who: () => () => boolean) {
	const queues = new Map<string, Promise<void>>();
	return {
		add(key: string, work: (still: () => boolean) => Promise<void>): void {
			const still = who();
			queues.set(key, (queues.get(key) ?? Promise.resolve()).then(() => (still() ? work(still) : undefined)).catch(() => undefined));
		},
		clear: () => queues.clear()
	};
}

/**
 * The page's own copies after Wabi has answered what it has. It names the copies it knows, and those go.
 * One that it took before it was asked and does not know any more was written long ago, or the server was
 * restarted: then nobody knows. Without this it would say "on its way" for good.
 */
export function stillOurs(ours: WrittenWords[], known: { own: string }[], askedMillis: number, now: number): WrittenWords[] {
	return ours.flatMap((words) => {
		if (known.some(({ own }) => own === words.own)) return [];
		if (words.stage !== 'waiting' || !words.takenMillis || words.takenMillis > askedMillis) return words;
		return now - words.atMillis > 3_600_000 ? [] : { ...words, stage: 'unsure' as const, why: null };
	});
}
