export type PlayerState = { currentTime: number; paused: boolean; ended: boolean; wantsToPlay?: boolean };
export type ResumePlan = { currentTime: number; play: boolean };

/** Where a player goes on after its address was replaced. */
export function planResume(state: PlayerState): ResumePlan {
	return {
		currentTime: Number.isFinite(state.currentTime) ? state.currentTime : 0,
		play: (!state.paused || state.wantsToPlay === true) && !state.ended
	};
}

/** Give a player a new address and let it go on where it was. */
export function resumeAt(player: HTMLMediaElement, plan: ResumePlan, apply: () => void): void {
	const ready = () => {
		if (plan.currentTime > 0) player.currentTime = plan.currentTime;
		if (plan.play) void player.play().catch(() => {});
	};
	player.addEventListener('loadedmetadata', ready, { once: true });
	apply();
	player.load();
}
