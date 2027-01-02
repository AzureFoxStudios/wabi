import { moveNotebook } from './db';
import { accountNotebook, guestNotebook } from './scope';

/** What a guest wrote down on this device belongs to the member their account became. */
export async function guestNotesGoAlong(server: string, account: number): Promise<void> {
	const from = await guestNotebook(server, account);
	if (from) await moveNotebook(from, accountNotebook(server, account));
}
