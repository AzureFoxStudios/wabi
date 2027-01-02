/**
 * House rules as a list, and as the one text the server keeps. Members, older apps and the terminal read
 * that text, so it is a plain numbered list in Markdown:
 *
 *     1. **Be kind**
 *        No insults, no piling on.
 *     2. No spam
 */
export interface Rule { id: number; name: string; more: string }
/** As many characters as the server takes. */
export const MOST_RULE_TEXT = 12_000;

let lastId = 0;
export const newRule = (name = '', more = ''): Rule => ({ id: --lastId, name, more });

const ESCAPED = /([\\`*_[\]<>#~])/g;
/** Words, not Markdown: a star somebody typed stays a star. */
const literal = (text: string): string => text.replace(ESCAPED, '\\$1').replace(/^(\d+)([.)])(?=\s)/, '$1\\$2').replace(/^([-+])(?=\s)/, '\\$1');
const readLiteral = (text: string): string => text.replace(/\\([\\`*_[\]<>#~.)+-])/g, '$1');

export function rulesToText(rules: readonly Pick<Rule, 'name' | 'more'>[]): string {
	return rules.map(({ name, more }) => ({ name: name.replace(/\s+/g, ' ').trim(), more: more.split('\n').map((line) => line.trim()).filter(Boolean) }))
		.filter(({ name, more }) => name || more.length)
		.map(({ name, more }, at) => {
			const mark = `${at + 1}. `, lines = name ? more : more.slice(1), first = name || more[0];
			// Two spaces at the end of a line keep the next one under it.
			return [`${mark}${lines.length ? `**${literal(first)}**` : literal(first)}`, ...lines.map((line) => `${' '.repeat(mark.length)}${literal(line)}`)].join('  \n');
		}).join('\n');
}

/** The list a text was made from. `null`: somebody wrote it by hand, and it stays a text until they say otherwise. */
export function rulesFromText(text: string): Rule[] | null {
	if (!text.trim()) return [];
	const rules: Rule[] = [];
	for (const line of text.replace(/\r/g, '').split('\n')) {
		const start = /^(\d+)\. (\*\*)?(.*?)(\*\*)?\s*$/.exec(line);
		if (start && Number(start[1]) === rules.length + 1) rules.push(newRule(readLiteral(start[3])));
		else if (/^ {3,}\S/.test(line) && rules.length) { const rule = rules[rules.length - 1]; rule.more += `${rule.more ? '\n' : ''}${readLiteral(line.trim())}`; }
		else return null;
	}
	// Only if it gives back the very same text is nothing lost by showing it as a list.
	return rulesToText(rules) === text.trim() ? rules : null;
}

/** What stands in front of a rule: 1. 2) 3: #4 §5 6️⃣ "Rule 7:" • - * ▪ :emoji: */
const KEYCAP = '\\uFE0F?\\u20E3';
const MARK = new RegExp(`^(?:(?:rules?|regla|no\\.?|nr\\.?|กฎ(?:ข้อ(?:ที่)?)?|ข้อ(?:ที่)?)\\s*)?(?:[#§]\\s*)?(?:(?:\\d${KEYCAP})+|\\u{1F51F}|\\d{1,2}(?=\\s*[.):\\-–—]))\\s*[.):\\-–—]*\\s*`, 'iu');
const BULLET = /^(?:[•‣◦·▪▫●○■□▶►➤➜→✦✧★☆✅☑✔❌🔹🔸🔷🔶]\uFE0F?|[-–—*+](?=\s)|<?a?:\w{2,32}:(?:\d+>)?)\s*/u;
const WORDED = /^(?:rule|regla|กฎข้อที่|กฎข้อ|ข้อที่|ข้อ)\s*\d{1,2}\b\s*[.):\-–—]*\s*/iu;
const unmarked = (line: string): string | null => {
	for (const mark of [WORDED, MARK, BULLET]) { const found = mark.exec(line)?.[0]; if (found) return line.slice(found.length); }
	return null;
};
/** Bold, underlined, headings and quotes as Discord writes them. */
const bare = (line: string): string => line.replace(/^\s*(?:>{1,3}\s+|#{1,3}\s+|-#\s+)/, '').replace(/\*\*\*|\*\*|__|~~|\|\|/g, '').trim();

/** "Be kind: no insults" is a name and one more sentence. A long sentence is a name of its own. */
function split(line: string): { name: string; more: string } {
	const parts = /^(.{3,60}?)(?::|\s[-–—]|[.!](?=\s\p{Lu}))\s+(\S.*)$/u.exec(line);
	return parts ? { name: parts[1].trim(), more: parts[2].trim() } : { name: line.replace(/(?<![.…])\.$/, ''), more: '' };
}

/**
 * Cuts a pasted text into rules. `left` has every line that is in none of them, so that the page can show
 * it: nothing goes missing without a word.
 */
export function cutRules(text: string): { rules: Rule[]; left: string[] } {
	const lines = text.replace(/\r\n?/g, '\n').split('\n').map(bare);
	const filled = lines.filter(Boolean);
	const rules: Rule[] = [], left: string[] = [];
	const add = (first: string, more: string[] = []) => {
		const { name, more: rest } = split(first);
		rules.push(newRule(name, [rest, ...more].filter(Boolean).join('\n')));
	};
	// Numbers, when there are any: the dots under a number are its details then.
	const numbered = (line: string) => [WORDED, MARK].some((mark) => mark.test(line));
	const starts = filled.filter(numbered).length > 1 ? numbered : filled.filter((line) => unmarked(line) !== null).length > 1 ? (line: string) => unmarked(line) !== null : null;
	if (starts) {
		let open: string[] | null = null;
		const close = () => { if (open) add(open[0], open.slice(1)); open = null; };
		for (const line of lines) {
			if (!line) { if (open?.[0]) close(); continue; }
			if (starts(line)) { close(); open = [unmarked(line) ?? line]; if (!open[0]) open = ['']; }
			else if (open) { if (!open[0]) open[0] = line; else open.push(unmarked(line) ?? line); }
			else left.push(line);
		}
		close();
		return { rules: rules.filter((rule) => rule.name || rule.more), left };
	}
	const blocks = lines.join('\n').split(/\n{2,}/).map((block) => block.split('\n').filter(Boolean)).filter((block) => block.length);
	if (blocks.length > 1) for (const [first, ...more] of blocks) add(first, more);
	else for (const line of filled) add(line);
	return { rules, left };
}
