/** The server limits how many requests one address sends in a second. A request it answers with 429 was not looked at, so it can simply be sent again. */
const TURNS = 8;

function pause(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const done = () => {
			clearTimeout(timer);
			signal?.removeEventListener('abort', done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal?.addEventListener('abort', done);
		if (signal?.aborted) done();
	});
}

/** Send a request, and again after a pause while the server says "too many requests": about 20 seconds in all. `ask` checks for itself whether it still should. */
export async function whenServerHasTime(
	ask: () => Promise<Response>,
	signal?: AbortSignal,
	wait: (ms: number, signal?: AbortSignal) => Promise<void> = pause
): Promise<Response> {
	for (let turn = 1; ; turn += 1) {
		const response = await ask();
		if (response.status !== 429 || turn >= TURNS) return response;
		const asked = Number(response.headers.get('retry-after')) * 1000;
		await wait(asked > 0 ? Math.min(asked, 10_000) : Math.min(turn * 700, 4000), signal);
	}
}
