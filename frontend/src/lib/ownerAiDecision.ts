/**
 * One decision of the owner about a member's own AI, with its questions: "for good?", or the
 * password, and that again after a wrong one. The table of AIs and the requests both use it.
 */
import { get } from 'svelte/store';
import { ensureFreshAccessToken } from './api/authRefresh';
import { requestStepupToken } from './api/stepup';
import { getAuthToken } from './authSession';
import { confirmAction, promptPassword } from './confirm';
import { _ } from './i18n';
import { asksPassword, decideOwnerAi, type OwnerAiAction } from './ownerAiRequests';

export type DecisionAbout = {
	/** As shown. */
	ai: string; member: string;
	/** Somebody else paused it too, so a resume does not start it yet. */
	pausedByOther: boolean;
	/** What the approval says before its own text. */
	approveBody?: string;
};
type Work = { server: string; here: () => boolean };

/** What to say afterwards; null when the owner changed their mind or this is no longer their screen. */
export async function askAndDecide(work: Work, action: OwnerAiAction, about: DecisionAbout, working: (on: boolean) => void): Promise<{ text: string; error: boolean } | null> {
	const t = get(_);
	const say = (key: string) => t(`member_ai.${key}`, { values: { ai: about.ai, member: about.member } });
	if (action.kind === 'deny' || action.kind === 'retire') {
		const agreed = await confirmAction({ title: say(`${action.kind}_title`), body: say(`${action.kind}_body`), confirm: say(`${action.kind}_confirm`), cancel: t('common.cancel'), danger: true });
		if (!agreed || !work.here()) return null;
	}
	let problem = '';
	for (;;) {
		let password: string | null = null;
		if (asksPassword(action.kind)) {
			const body = action.kind === 'approve' ? about.approveBody : say(about.pausedByOther ? 'resume_body_other' : 'resume_body');
			password = await promptPassword({ title: say(`${action.kind}_title`), body: [problem, body].filter(Boolean).join(' '), label: say('password'), confirm: say(`${action.kind}_confirm`), cancel: t('common.cancel') });
			if (!password || !work.here()) return null;
		}
		working(true);
		await ensureFreshAccessToken(work.server).catch(() => undefined);
		const token = getAuthToken(work.server);
		if (!work.here()) return null;
		const answer = token
			? await decideOwnerAi({ server: work.server, token }, action, password, { stepup: requestStepupToken })
			: { outcome: 'failed' as const, key: 'member_ai.not_sent', reason: undefined };
		password = null;
		if (!work.here()) return null;
		if (answer.outcome === 'password') {
			working(false);
			problem = answer.reason ?? t(answer.key);
			continue;
		}
		if (answer.outcome === 'done') return { text: say(answer.note ? `${action.kind}_unsaved` : `done_${action.kind}`), error: false };
		return { text: t(answer.key, { values: { reason: answer.reason ?? '' } }), error: true };
	}
}
