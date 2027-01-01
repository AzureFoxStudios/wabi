// The way to the picture of this change: node scripts/changes.mjs picture slides-in-your-language
export const look = { as: 'mira' };
export default async ({ page, open }) => {
	await open.workspace('Present');
	const turnOn = page.getByRole('button', { name: 'Turn on Present', exact: true });
	if (await turnOn.isVisible()) await turnOn.click();
	await page.getByRole('button', { name: 'New presentation', exact: true }).first().waitFor();
	await page.evaluate(async () => (await import('/src/lib/i18n/index.ts')).setAppLocale('th'));
	await page.getByRole('button', { name: 'งานนำเสนอใหม่', exact: true }).first().click();
	await page.locator('.present-film').waitFor();
	return page.locator('.wabi-workspace');
};
