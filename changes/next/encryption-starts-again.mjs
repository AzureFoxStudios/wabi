/** Theo's device knows the chat with Iris as encrypted. An older backup of the server is back, and Iris was not there since. */
const publicKey = async (name, use) => Buffer.from(await crypto.subtle.exportKey('raw', (await crypto.subtle.generateKey({ name, namedCurve: 'P-256' }, true, use)).publicKey)).toString('base64');
export default async ({ page, open, world }) => {
	const phone = 'iris-phone';
	await world.ask('/e2ee/devices', 'iris', { deviceId: phone, label: 'Chrome on Android', encryptionPublicKey: await publicKey('ECDH', ['deriveBits']), signingPublicKey: await publicKey('ECDSA', ['sign', 'verify']) });
	const { channelId } = await world.tell('theo', 'create-dm', { targetUserId: `user-${world.people.iris.id}` }, 'dm-created', 'dm-error');
	world.chats['Iris Wong'] = channelId;
	await page.reload();
	await open.chat('Iris Wong');
	await page.locator('.dm-conversation textarea').waitFor();
	await page.route(`**/api/e2ee/channels/${encodeURIComponent(channelId)}`, async (route) => {
		const answer = await (await route.fetch()).json();
		await route.fulfill({ json: { ...answer, enabled: false, pendingDefault: true, freeEpochs: true, epoch: 0, needsRekey: false, keyEnvelopes: [],
			devices: answer.devices.filter(({ deviceId }) => deviceId !== phone), missingUserIds: [world.people.iris.id] } });
	});
	await page.reload();
	await open.chat('Iris Wong');
	const gate = page.locator('.dm-gate');
	await gate.getByText('Encryption has to start again').waitFor();
	return gate;
};
