// The way to the picture of this change: node scripts/changes.mjs picture plain-words-in-a-room
export default async ({ page, open }) => {
	await open.room('general');
	return page.locator('.composer');
};
