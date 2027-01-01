export default async ({ page, open }) => {
	await open.room('art');
	await page.locator('img.inline-image').last().click();
	const viewer = page.locator('.viewer'), whole = await viewer.locator('.picture img').boundingBox();
	await page.mouse.move(whole.x + whole.width * 0.6, whole.y + whole.height * 0.45);
	for (let turn = 0; turn < 5; turn++) await page.mouse.wheel(0, -100);
	return viewer;
};
