/** Nora calls. Nobody picks up. */
export default async ({ page, open, world }) => {
	await open.room('general');
	world.online.nora.socket.emit('call-initiate', { targetUserId: `user-${world.people.theo.id}`, isVideoCall: false, requestId: crypto.randomUUID(), routes: ['p2p', 'wabidb'] });
	const call = page.locator('.incoming-call-modal');
	await call.locator('.caller-avatar img').waitFor();
	return call;
};
