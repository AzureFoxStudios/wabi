/** #general in a window of its own, pulled thin. The popup is a page of its own, so the picture is of that. */
export default async ({ page, open, world }) => {
	await open.room('general');
	const [popup] = await Promise.all([page.waitForEvent('popup'), page.evaluate(async (id) => {
		(await import('/src/lib/detachedPanels.ts')).openChannelWindow({ id, name: 'general' });
	}, world.rooms.general)]);
	await popup.setViewportSize({ width: 260, height: 420 });
	await popup.locator('.messages-pane .message').last().waitFor();
	return popup.locator('.detached');
};
