// A message can mount twice during acknowledgement or when changing rooms.
// No stored message data, no shared identifiers between accounts. Once an
// arrival is older than ten seconds a user can still choose Replay with sound.
export function recentArrivals() {
	const seen = new Map<string, number>();
	return (scope: string, messageKey: string, sent: number, now = Date.now()) => {
		if (!messageKey || !Number.isFinite(sent) || sent - now > 1000 || now - sent >= 10000) return false;
		for (const [key, expires] of seen) {
			if (expires > now) break;
			seen.delete(key);
		}
		const key = JSON.stringify([scope, messageKey]);
		if (seen.has(key)) return false;
		if (seen.size >= 256) seen.delete(seen.keys().next().value!);
		seen.set(key, now + 11000);
		return true;
	};
}

export const firstArrival = recentArrivals();
