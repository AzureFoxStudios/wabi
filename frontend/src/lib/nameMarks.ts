/**
 * Names shown so that a person notices what hides in them. The server refuses most invisible
 * characters in new names; an older name, or one from a changed file, may still hold them.
 */
const INVISIBLE = /[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/u;

const code = (char: string) => `U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;

/** The name with every character that draws nothing written out, like ⟨U+200B⟩. A plain space stays. */
export function revealHidden(name: string): string {
	return Array.from(name, (char) => (char !== ' ' && INVISIBLE.test(char) ? `⟨${code(char)}⟩` : char)).join('');
}

const SCRIPTS: Array<[string, RegExp]> = [
	['latin', /\p{Script=Latin}/u], ['cyrillic', /\p{Script=Cyrillic}/u], ['greek', /\p{Script=Greek}/u], ['other', /\p{L}/u]
];

/**
 * What the owner is told about a name: letters that are not plain English ones, each with its
 * number, and whether two alphabets are mixed, as in a name made to look like another one.
 */
export function nameMarks(name: string): { hidden: boolean; mixed: boolean; unusual: string[] } {
	const letters = Array.from(name).filter((char) => char.codePointAt(0)! > 126 || char.codePointAt(0)! < 32);
	const scripts = new Set(Array.from(name.normalize('NFKC')).flatMap((char) => SCRIPTS.find(([, test]) => test.test(char))?.[0] ?? []));
	return {
		hidden: Array.from(name).some((char) => char !== ' ' && INVISIBLE.test(char)),
		mixed: scripts.size > 1,
		unusual: [...new Set(letters)].map((char) => (INVISIBLE.test(char) ? code(char) : `${char} ${code(char)}`))
	};
}
