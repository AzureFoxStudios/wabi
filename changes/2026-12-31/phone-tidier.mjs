export const look = { phone: true, as: 'mira', before: '75411537b' };
export default async ({ page, open, world }) => {
	await open.room('general');
	await page.evaluate((channelId) => dispatchEvent(new CustomEvent('wabi:channel-settings', { detail: { channelId } })), world.rooms.general);
	await page.getByRole('tab', { name: 'Retention' }).click();
	return page.locator('.channel-settings');
};
