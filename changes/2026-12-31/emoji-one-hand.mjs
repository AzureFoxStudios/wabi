export const look = { before: '75411537b', height: 560, margin: 8 };
export default async ({ page, open }) => {
	await open.room('general');
	await page.getByRole('button', { name: 'Add emoji' }).click();
	await page.getByPlaceholder('Search every emoji').fill('heart');
	await page.locator('.emoji-btn').first().waitFor();
	const tones = page.locator('.tones-btn').first();
	if (await tones.count()) await tones.click(); // the older version has no such button
	return page.locator('.emoji-picker');
};
