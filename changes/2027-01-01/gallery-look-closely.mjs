export default async ({ page, open }) => {
	await open.room('sketches');
	await page.locator('.gallery-card[aria-label="Open lantern-lake.webp"]').last().click();
	const viewer = page.locator('.viewer'), whole = await viewer.locator('.picture img').boundingBox();
	await viewer.locator('.picture__press').click({ position: { x: whole.width * 0.77, y: whole.height * 0.435 } });
	await viewer.getByRole('textbox').fill('This one could glow more');
	await page.keyboard.press('Enter');
	await viewer.locator('.said').waitFor();
	await page.mouse.move(whole.x + whole.width * 0.77, whole.y + whole.height * 0.435);
	for (let turn = 0; turn < 5; turn++) await page.mouse.wheel(0, -100);
	return viewer;
};
