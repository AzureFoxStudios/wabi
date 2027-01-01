export default async ({ page, open }) => {
	await open.settings('Chat & uploads');
	return page.locator('section[aria-labelledby="chat-media-title"]');
};
