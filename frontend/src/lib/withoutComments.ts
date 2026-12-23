/**
 * For the tests that read the app's own source: the source without its comments, line by line.
 * Only the comment goes, never code that follows it on the same line. Comments in HTML stay.
 */
export function withoutComments(source: string): string {
	return source.replace(/^\s*(?:\/\/.*|\*\/|(?:\/\*|\*(?=[\s/]|$))(?:(?!\*\/).)*(?:\*\/)?)/gm, '');
}
