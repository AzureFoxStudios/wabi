/** All eight places for device keys are taken by others, so Theo's new browser gets none. */
export default async ({ page, open, world }) => {
	const mine = '/e2ee/devices', key = 'A'.repeat(88);
	for (const { deviceId, revokedAt } of (await world.ask(mine, 'theo')).devices) if (!revokedAt) await world.ask(`${mine}/${deviceId}`, 'theo', undefined, 'DELETE');
	for (const label of ['Firefox on Windows', 'Chrome on Android', 'Wabi app on Linux', 'Safari on iOS', 'Firefox on Linux', 'Edge on Windows', 'Chrome on Linux', 'Firefox on Android']) {
		await world.ask(mine, 'theo', { deviceId: label.replaceAll(' ', '_'), label, encryptionPublicKey: key, signingPublicKey: key });
	}
	world.chats['Iris Wong'] = (await world.tell('theo', 'create-dm', { targetUserId: `user-${world.people.iris.id}` }, 'dm-created', 'dm-error')).channelId;
	await page.reload();
	await open.chat('Iris Wong');
	const gate = page.locator('.dm-gate');
	await gate.getByRole('button', { name: 'Choose one to remove' }).waitFor();
	return gate;
};
