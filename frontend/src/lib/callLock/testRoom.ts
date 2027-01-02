// A voice room, and a server that keeps the cards and hands them out when somebody asks. For tests only.
import type { GroupHost } from './groupLock';
import { RoomLock, type RoomLine } from './roomLock';
import { Group, type Person } from './testGroup';

export const lockOf = (one: Person): RoomLock => one.lock as RoomLock;

export class Room extends Group {
	/** Whether the line of somebody has room for a few keys beside the voice. */
	roomy: (one: Person) => boolean = () => true;
	/** Who has asked for whose cards. */
	readonly wanted: { from: Person; of: string[] }[] = [];
	/** What the server makes of the cards on the way to who asked. */
	hands: (cards: Record<string, string>, to: Person) => unknown = (cards) => cards;

	override lock(user: string, host: GroupHost): RoomLock { return new RoomLock('trip', user, host); }

	override line(of: Person): RoomLine {
		return Object.assign(super.line(of), {
			hasRoom: () => this.roomy(of),
			wants: (sockets: readonly string[]) => {
				this.wanted.push({ from: of, of: [...sockets] });
				setTimeout(() => {
					const cards = this.hands(Object.fromEntries(sockets.flatMap((socket) => { const card = this.inside.get(socket)?.card; return typeof card === 'string' ? [[socket, card]] : []; })), of);
					if (cards) lockOf(of).cards(cards);
				}, 0);
			}
		});
	}

	override about({ card }: Person): unknown { return typeof card === 'string' ? true : card; }
	/** The whole list, as the server sends it to who has come. */
	list(without: Person): [string, string, unknown][] { return [...this.inside].filter(([, one]) => one !== without).map(([socket, one]) => [one.user, socket, this.about(one)]); }
	override entered(one: Person): void { if (one.lock) lockOf(one).roster(this.list(one)); }
	protected override reach(to: Person, from: Person, words: any, first?: boolean): void { if (to.lock) lockOf(to).heard(from.user.slice(5), from.socket, words, first ? from.card : undefined); }
}
