/**
 * Callers that need the same answer while it is on its way share one request. Nothing is kept once
 * the answer is there: the next caller asks anew.
 */
export function askTogether<T>(ask: () => Promise<T>): (about: string) => Promise<T> {
	const open = new Map<string, Promise<T>>();
	return (about) => {
		const running = open.get(about);
		if (running) return running;
		const answer = ask().finally(() => {
			if (open.get(about) === answer) open.delete(about);
		});
		open.set(about, answer);
		return answer;
	};
}
