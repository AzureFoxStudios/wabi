/** Who has an account on a place, and who is new since the last look: "Mia is here". */
import { call } from './community';

interface Person { userId: number; username: string }

export async function people(server: string): Promise<Person[]> {
	return await call<Person[]>(server, 'users');
}

/** The names of those who are not in `known` yet. They are in it afterwards. An AI or a bot is nobody who came. */
export async function arrivals(server: string, known: Set<number>): Promise<string[]> {
	const names: string[] = [];
	for (const { userId, username } of (await people(server)).filter((person) => !known.has(person.userId)).sort((a, b) => a.userId - b.userId)) {
		const { isBot } = await call<{ isBot?: boolean }>(server, `user/profile/${userId}`);
		known.add(userId);
		if (!isBot) names.push(username);
	}
	return names;
}
