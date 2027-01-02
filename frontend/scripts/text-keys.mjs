/**
 * The texts a source file names, as they stand in the English file. A whole key counts, and so does the start of
 * one: `messages.${kind}` and 'messages.' + kind stand for everything below `messages`, `calls.end_${why}` for all
 * that begin like that. An event name or a file name is no text.
 * @param {string} code
 * @param {Record<string, any>} catalog
 * @returns {string[]} keys of single texts
 */
export function textKeys(code, catalog) {
	/** @type {Set<string>} */
	const found = new Set();
	/** @param {any} node @param {string} key */
	const all = (node, key) => { if (node && typeof node === 'object') for (const part of Object.keys(node)) all(node[part], `${key}.${part}`); else found.add(key); };
	for (const [, written, goesOn] of code.matchAll(/['"`]([a-z][a-z0-9_]*\.[A-Za-z0-9_.-]*)(['"`]|\$\{)?/g)) {
		const steps = written.split('.'), last = /** @type {string} */ (steps.pop());
		const above = steps.reduce((/** @type {any} */ node, step) => (node && typeof node === 'object' && Object.hasOwn(node, step) ? node[step] : undefined), catalog);
		if (!above || typeof above !== 'object') continue;
		const path = steps.join('.');
		if (Object.hasOwn(above, last)) all(above[last], `${path}.${last}`);
		// Only the start of a name: something is put behind it.
		if (!last || goesOn === '${' || !Object.hasOwn(above, last)) for (const name of Object.keys(above)) if (name.startsWith(last)) all(above[name], `${path}.${name}`);
	}
	return [...found];
}

/**
 * These texts of a language file, or all the others.
 * @param {Record<string, any>} all
 * @param {(key: string) => boolean} wanted
 * @returns {Record<string, any>}
 */
export function textsWith(all, wanted, above = '') {
	/** @type {Record<string, any>} */
	const part = {};
	for (const [name, text] of Object.entries(all)) {
		const key = above + name;
		if (text && typeof text === 'object') {
			const below = textsWith(text, wanted, `${key}.`);
			if (Object.keys(below).length) part[name] = Array.isArray(text) ? text : below;
		} else if (wanted(key)) part[name] = text;
	}
	return part;
}
