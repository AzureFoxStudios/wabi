/** Jun has never opened Wabi, so there is no key for Jun yet. */
export const look = { phone: true };
export default async ({ page, open, world }) => {
	const { channelId } = await world.tell('theo', 'create-dm', { targetUserId: `user-${world.people.jun.id}` }, 'dm-created', 'dm-error');
	world.chats['Jun Sato'] = channelId;
	await open.chat('Jun Sato');
	const row = page.locator('.dm-gate[data-gate="pending"]');
	await row.getByText('Waiting for Jun Sato').waitFor();
	return row;
};
