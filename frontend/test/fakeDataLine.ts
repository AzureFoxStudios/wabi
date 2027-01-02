/**
 * Enough of WebRTC for a file on a data channel, with the test in charge of time: nothing is gathered,
 * opened, sent away or lost until the test says so. The test plays the other device.
 */
type Handler = ((event: any) => void) | null;

export class FakeChannel {
	readyState: 'connecting' | 'open' | 'closed' = 'connecting';
	binaryType = 'blob';
	bufferedAmount = 0;
	bufferedAmountLowThreshold = 0;
	onopen: Handler = null;
	onmessage: Handler = null;
	onerror: Handler = null;
	onclose: Handler = null;
	onbufferedamountlow: Handler = null;
	/** Everything this side has sent, texts already read as JSON. */
	sent: any[] = [];
	/** It has only just arrived here. It calls itself open, but what is said on it now gets lost: Chromium does that now and then. */
	early = false;

	send(data: string | ArrayBuffer): void {
		if (this.readyState !== 'open') throw new Error('InvalidStateError: the channel is not open');
		if (!this.early) this.sent.push(typeof data === 'string' ? JSON.parse(data) : data);
	}
	close(): void {
		this.readyState = 'closed';
	}
	/** The other device is there. */
	open(): void {
		this.readyState = 'open';
		this.onopen?.({});
	}
	/** Something arrives from the other device. */
	receive(data: object | ArrayBuffer): void {
		this.early = false;
		this.onmessage?.({ data: data instanceof ArrayBuffer ? data : JSON.stringify(data) });
	}
	/** The other device is gone, or closed its end. */
	drop(): void {
		if (this.readyState === 'closed') return;
		this.readyState = 'closed';
		this.onclose?.({});
	}
	words(): any[] {
		return this.sent.filter((item) => !(item instanceof ArrayBuffer));
	}
	bytes(): number {
		return this.sent.reduce((sum, item) => sum + (item instanceof ArrayBuffer ? item.byteLength : 0), 0);
	}
}

export class FakePeer {
	/** Every connection made since the last `reset`, oldest first. */
	static made: FakePeer[] = [];
	static reset(): void {
		FakePeer.made = [];
	}

	connectionState = 'new';
	signalingState = 'stable';
	iceGatheringState = 'new';
	localDescription: RTCSessionDescriptionInit | null = null;
	remoteDescription: RTCSessionDescriptionInit | null = null;
	candidates: unknown[] = [];
	channel: FakeChannel | null = null;
	onicecandidate: Handler = null;
	onconnectionstatechange: Handler = null;
	ondatachannel: Handler = null;
	private listeners = new Map<string, Set<() => void>>();

	constructor() {
		FakePeer.made.push(this);
	}
	addEventListener(event: string, listener: () => void): void {
		this.listeners.set(event, (this.listeners.get(event) ?? new Set()).add(listener));
	}
	removeEventListener(event: string, listener: () => void): void {
		this.listeners.get(event)?.delete(listener);
	}
	createDataChannel(): FakeChannel {
		return (this.channel = new FakeChannel());
	}
	async createOffer(): Promise<RTCSessionDescriptionInit> {
		return { type: 'offer', sdp: 'my offer' };
	}
	async createAnswer(): Promise<RTCSessionDescriptionInit> {
		return { type: 'answer', sdp: 'my answer' };
	}
	async setLocalDescription(description: RTCSessionDescriptionInit): Promise<void> {
		this.localDescription = description;
		this.signalingState = description.type === 'offer' ? 'have-local-offer' : 'stable';
		this.iceGatheringState = 'gathering';
	}
	async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
		if (description.type === 'answer' && this.signalingState !== 'have-local-offer') throw new Error('InvalidStateError');
		this.remoteDescription = description;
		this.signalingState = description.type === 'offer' ? 'have-remote-offer' : 'stable';
	}
	async addIceCandidate(candidate: unknown): Promise<void> {
		this.candidates.push(candidate);
	}
	close(): void {
		this.connectionState = 'closed';
		this.channel?.close();
	}
	/** All ways to reach this device are known. */
	gathered(): void {
		this.iceGatheringState = 'complete';
		for (const listener of this.listeners.get('icegatheringstatechange') ?? []) listener();
	}
	state(next: string): void {
		this.connectionState = next;
		this.onconnectionstatechange?.({});
		for (const listener of this.listeners.get('connectionstatechange') ?? []) listener();
	}
	/** The other device's channel arrives here, and a moment later its first word. */
	arrive(speaks = true): FakeChannel {
		this.channel = new FakeChannel();
		this.channel.readyState = 'open';
		this.channel.early = true;
		this.ondatachannel?.({ channel: this.channel });
		if (speaks) this.channel.receive({ type: 'transfer-control', action: 'here' });
		return this.channel;
	}
}

/** Puts the fakes where a browser has the real ones; call it before the module under test is used. */
export function installFakeLine(): void {
	class Plain {
		constructor(init: object) {
			Object.assign(this, init);
		}
	}
	Object.assign(globalThis, { RTCPeerConnection: FakePeer, RTCSessionDescription: Plain, RTCIceCandidate: Plain });
}

/** Lets everything that is already settled run on. */
export const settled = (): Promise<void> => new Promise((next) => setTimeout(next, 0));
