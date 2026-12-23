import type { MyAiAnswer } from './myAi';

type Say = (key: string, options?: { values?: Record<string, string | number> }) => string;

/** What to tell the member when a change did not clearly happen; the server's own sentence when it gave one. */
export function myAiProblem(say: Say, answer: Exclude<MyAiAnswer, { kind: 'ok' }>): string {
	switch (answer.kind) {
		case 'refused': return answer.reason ? say('my_ai.refused', { values: { reason: answer.reason } }) : say('my_ai.why_other');
		case 'old': return say('my_ai.part_old');
		case 'signed_out': return say('my_ai.view_signed_out');
		case 'password': return say('my_ai.password_again');
		case 'unsure': return say('my_ai.unsure');
		case 'failed': return say('my_ai.failed');
	}
}
