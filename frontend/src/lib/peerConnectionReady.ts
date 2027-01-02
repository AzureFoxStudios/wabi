/** Negotiation started is not a connected transport. Bounded wait with no
 * replacement of the connection owner's event handlers. */
export function waitForPeerConnection(pc: RTCPeerConnection, timeoutMs = 15000): Promise<void> {
	return new Promise((resolve, reject) => {
		const finish = (error?: Error) => {
			clearTimeout(timer);
			pc.removeEventListener('connectionstatechange', changed);
			if (error) reject(error); else resolve();
		};
		const changed = () => {
			if (pc.connectionState === 'connected') finish();
			else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
				finish(new Error(`Peer connection ${pc.connectionState}`));
			}
		};
		const timer = setTimeout(() => finish(new Error('Peer connection timed out')), timeoutMs);
		pc.addEventListener('connectionstatechange', changed);
		changed();
	});
}

/** Ways to reach this device are looked for this long; what is known by then has to do. */
const GATHER_LIMIT_MS = 6000;

/** Waits until a connection knows every way to reach this device, so that one message can carry them all. */
export async function gathered(pc: RTCPeerConnection): Promise<void> {
	if (pc.iceGatheringState === 'complete') return;
	await new Promise<void>((resolve) => {
		const finish = () => {
			clearTimeout(timer);
			pc.removeEventListener('icegatheringstatechange', check);
			resolve();
		};
		const check = () => { if (pc.iceGatheringState === 'complete') finish(); };
		const timer = setTimeout(finish, GATHER_LIMIT_MS);
		pc.addEventListener('icegatheringstatechange', check);
	});
}
