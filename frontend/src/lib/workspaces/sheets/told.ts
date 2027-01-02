/** Something a person did that can't be done. `key` names the sentence in the language files; SheetsGrid says it. */
export class Told extends Error {
	constructor(readonly key: string, readonly values: Record<string, string | number> = {}) {
		super(key);
	}
}
