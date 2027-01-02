/** Errors that were written for a person to read. No imports: the file readers and the slides use it too. */

/** An error whose message is already in the person's language. */
export class Said extends Error {}
/** A sentence that isn't in anybody's language yet: its key and what stands in it. */
export type Phrase = { key: string; values?: Record<string, string | number> };
/** For code that knows what is wrong but not who reads it. Its message is for the console and the tests. */
export class Told extends Error {
	constructor(message: string, readonly key: string, readonly values: Record<string, string | number> = {}) { super(message); }
}
