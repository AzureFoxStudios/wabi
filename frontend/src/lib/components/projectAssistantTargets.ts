/**
 * Which bots and computers the Project Assistant offers this person. The server decides and refuses;
 * this only keeps the screen from offering what it would refuse. What the server did not say counts
 * as no.
 */
export type AssistantMember = { id: number; name: string; isBot: boolean; usableByYou?: boolean; aiPaused?: boolean; noProgram?: boolean };
export type AssistantWorker = { workerId: string; botUserId: number; harness: string; provider: string; model: string };
type AssistantRun = { botUserId: number; provider: string; model: string; viewerMayMove?: boolean };

/** Not usable: marked as paid for by a member who did not share it with this Project. */
export const usableBot = (members: AssistantMember[], botUserId: number): boolean =>
	members.some((member) => member.id === botUserId && member.isBot && member.usableByYou === true);

/** A member's AI that is paused: it takes a request, and does nothing until it works again. */
export const pausedAi = (members: AssistantMember[], botUserId: number): boolean =>
	members.some((member) => member.id === botUserId && member.aiPaused === true);

/** An AI that only talks in rooms: nothing here could begin a request for it, and the server refuses one. */
export const hasNoProgram = (members: AssistantMember[], botUserId: number): boolean =>
	members.some((member) => member.id === botUserId && member.noProgram === true);

/** The one to start with: the first that can take a request, or else the first there is. */
export const firstChoice = (members: AssistantMember[]): AssistantMember | undefined => {
	const bots = members.filter((member) => member.isBot);
	return bots.find((bot) => usableBot(members, bot.id) && !hasNoProgram(members, bot.id)) ?? bots.find((bot) => usableBot(members, bot.id)) ?? bots[0];
};

/** Only the person who asked, or staff above them, sends a request on to another bot. */
export const mayMoveRun = (run: AssistantRun): boolean => run.viewerMayMove === true;

export function resumeTargetsFor<W extends AssistantWorker>(run: AssistantRun, workers: W[], members: AssistantMember[]): W[] {
	return workers.filter((worker) => (!run.provider || (worker.provider === run.provider && worker.model === run.model))
		&& (mayMoveRun(run) || worker.botUserId === run.botUserId)
		&& usableBot(members, worker.botUserId));
}

export function backupTargetsFor<W extends AssistantWorker>(selected: W | undefined, workers: W[], members: AssistantMember[]): W[] {
	if (!selected) return [];
	return workers.filter((worker) => worker.workerId !== selected.workerId && worker.harness === selected.harness
		&& worker.provider === selected.provider && worker.model === selected.model && usableBot(members, worker.botUserId));
}
