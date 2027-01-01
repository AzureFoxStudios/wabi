import type { FixtureSocket } from './callCoreFixture';

/**
 * What the call code asks of a browser before pictures go over the server. bun has none of it. Nothing is
 * encoded here: a test sees which cameras are open, and where. Returns how to take it away again.
 */
export function picturesOverTheServer(): () => void {
	const page = globalThis as any, { VideoEncoder, VideoDecoder, VideoFrame } = page, { createElement } = page.document;
	class Codec { static isConfigSupported = async () => ({ supported: true }); configure() {} encode() {} decode() {} close() {} }
	Object.assign(page, { VideoEncoder: Codec, VideoDecoder: Codec, VideoFrame: Codec });
	page.document.createElement = () => ({ play: async () => {}, getContext: () => ({ drawImage() {} }) });
	return () => { Object.assign(page, { VideoEncoder, VideoDecoder, VideoFrame }); page.document.createElement = createElement; };
}

/** Which pictures this side says are off, in the order it says so. */
export const saidOff = (socket: FixtureSocket) => socket.all('wabidb-media').filter(({ kind, ended, source }) => kind === 'video' && ended && source).map(({ source }) => source);
