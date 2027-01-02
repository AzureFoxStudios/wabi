/** What a call says about its lock (callLock/callLock.ts, groupLock.ts, roomLock.ts): in the words of the chats (privacy/privacyState.ts),
 *  and with the question where it needs an answer. Every word is a key of the texts, and may name somebody: {name}. In a call of two that
 *  is the other one, in a group or a voice room whoever it is about. */
import type { LockView, WhyOpen } from './callLock/callLock';
import type { CallSession } from './callSessionTypes';
import type { IconName } from './components/ui/icons';

export type LockAnswer = 'talkAnyway' | 'tryAgain' | 'accept';
export interface LockWords {
	readonly icon: IconName;
	readonly state: string;
	readonly sentence?: string;
	readonly more?: string;
	/** In a call of two nothing is heard until somebody has pressed this, or has left. In a group it can be about one of them alone. */
	readonly answer?: { readonly what: LockAnswer; readonly label: string };
	/** Mostly over in a moment, and then not worth a word. */
	readonly soonOver?: true;
}

const WHY_OPEN: Record<WhyOpen, string> = {
	'older-app': 'calls.lock_older',
	'no-key-there': 'calls.lock_no_key_there',
	'no-key-here': 'calls.lock_no_key_here',
	'older-server': 'calls.lock_older_server',
	livekit: 'calls.lock_livekit'
};
/** A voice room is locked again once whoever cannot do that has left. */
const WHY_OPEN_ROOM: Record<WhyOpen, string> = {
	...WHY_OPEN,
	'older-app': 'calls.lock_older_room',
	'no-key-there': 'calls.lock_no_key_there_room',
	'no-key-here': 'calls.lock_no_key_here_room'
};

/** null: there is nothing to say. What is `wrong` ends the call, and the end has words of its own. */
export function callLockWords(view: LockView | undefined, kind: CallSession['kind'] = 'direct'): LockWords | null {
	const group = kind !== 'direct', why = (kind === 'channel' ? WHY_OPEN_ROOM : WHY_OPEN)[view?.why as WhyOpen];
	switch (view?.state) {
		case 'asking': return { icon: 'hourglass', state: 'privacy.state.checking_short', soonOver: true };
		case 'waiting': return { icon: 'hourglass', state: 'calls.lock_waiting', soonOver: true };
		case 'locked': return { icon: 'lock', state: 'privacy.state.experimental_encryption', sentence: 'privacy.sentence.experimental_encryption', ...(view.twice && { more: 'calls.lock_twice' }) };
		case 'open': return { icon: 'lockOpen', state: 'privacy.state.server_readable', sentence: why };
		case 'ask': return { icon: 'lockOpen', state: group ? 'calls.lock_ask_group' : 'calls.lock_ask', sentence: why, answer: { what: 'talkAnyway', label: 'calls.lock_talk' } };
		case 'missing': return { icon: 'warn', state: 'calls.lock_missing', sentence: kind === 'channel' ? 'calls.lock_missing_room' : group ? 'calls.lock_missing_group' : 'calls.lock_missing_why', answer: { what: 'tryAgain', label: 'calls.lock_again' } };
		case 'new-device': return { icon: 'warn', state: 'calls.lock_new_device', sentence: group ? 'calls.lock_new_device_group' : 'calls.lock_new_device_why', answer: { what: 'accept', label: 'calls.lock_accept' } };
		case 'left-out': return { icon: 'warn', state: 'calls.lock_left_out', sentence: 'calls.lock_left_out_why' };
		default: return null;
	}
}
