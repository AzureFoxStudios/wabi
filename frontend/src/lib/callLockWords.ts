/** What a call of two says about its lock (callLock/callLock.ts): in the words of the chats (privacy/privacyState.ts), and with the
 *  question where it needs an answer. Every word is a key of the texts, and may name the other one: {name}. */
import type { LockView, WhyOpen } from './callLock/callLock';
import type { IconName } from './components/ui/icons';

export type LockAnswer = 'talkAnyway' | 'tryAgain' | 'accept';
export interface LockWords {
	readonly icon: IconName;
	readonly state: string;
	readonly sentence?: string;
	/** Nothing is heard until somebody has pressed this, or has left. */
	readonly answer?: { readonly what: LockAnswer; readonly label: string };
	/** Mostly over in a moment, and then not worth a word. */
	readonly soonOver?: true;
}

const WHY_OPEN: Record<WhyOpen, string> = {
	'older-app': 'calls.lock_older',
	'no-key-there': 'calls.lock_no_key_there',
	'no-key-here': 'calls.lock_no_key_here'
};

/** null: there is nothing to say. What is `wrong` ends the call, and the end has words of its own. */
export function callLockWords(view: LockView | undefined): LockWords | null {
	switch (view?.state) {
		case 'asking': return { icon: 'hourglass', state: 'privacy.state.checking_short', soonOver: true };
		case 'waiting': return { icon: 'hourglass', state: 'calls.lock_waiting', soonOver: true };
		case 'locked': return { icon: 'lock', state: 'privacy.state.experimental_encryption', sentence: 'privacy.sentence.experimental_encryption' };
		case 'open': return { icon: 'lockOpen', state: 'privacy.state.server_readable', sentence: WHY_OPEN[view.why as WhyOpen] };
		case 'ask': return { icon: 'lockOpen', state: 'calls.lock_ask', sentence: WHY_OPEN[view.why as WhyOpen], answer: { what: 'talkAnyway', label: 'calls.lock_talk' } };
		case 'missing': return { icon: 'warn', state: 'calls.lock_missing', sentence: 'calls.lock_missing_why', answer: { what: 'tryAgain', label: 'calls.lock_again' } };
		case 'new-device': return { icon: 'warn', state: 'calls.lock_new_device', sentence: 'calls.lock_new_device_why', answer: { what: 'accept', label: 'calls.lock_accept' } };
		default: return null;
	}
}
