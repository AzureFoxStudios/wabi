/**
 * A screen somebody shares in a LiveKit room. Nothing of it is downloaded until this person asks for it, and until then an
 * empty stream stands for it. How far that is stands on the stream itself (callingLivekit.ts), which stays the same one
 * meanwhile: so this is asked again each time the list of screens comes, and the answer is always a new one.
 */
export interface LivekitShare {
	owner: string;
	/** Nobody asked for it; it was asked for and the first picture is on its way; it is there. */
	state: 'offered' | 'coming' | 'open';
}

type Marked = MediaStream & {
	__wabiLivekitShare?: true;
	__wabiLivekitShareOwnerId?: string;
	__wabiLivekitSharePending?: boolean;
	__wabiLivekitShareViewing?: boolean;
};

export function livekitShareOf(stream: MediaStream | null | undefined): LivekitShare | null {
	const marked = stream as Marked | null | undefined;
	if (!marked?.__wabiLivekitShare) return null;
	return {
		owner: marked.__wabiLivekitShareOwnerId ?? '',
		state: !marked.__wabiLivekitSharePending ? 'open' : marked.__wabiLivekitShareViewing ? 'coming' : 'offered'
	};
}
