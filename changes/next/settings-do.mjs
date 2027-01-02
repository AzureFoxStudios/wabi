/** Four saved servers, and the strip with them on the right. */
export default async ({ page, open }) => {
	await open.settings('Layout & panels');
	await page.getByRole('radiogroup', { name: 'Server rail side' }).getByRole('radio', { name: 'Right' }).click();
	await page.waitForTimeout(1500); // it is with the account after half a second
	await page.evaluate(() => {
		const server = (url, localAlias, order) => ({ url, localAlias, folderId: null, order, firstConnectedAt: 1, lastConnectedAt: 9 - order, lastUsername: null, lastDbUserId: null, hasRegisteredSession: false, hasGuestSession: false });
		localStorage.setItem('wabi.savedServers.v1', JSON.stringify({ folders: [], entries: [server('https://studio.example', 'Studio', 1), server('https://garden.example', 'Garden', 2), server('https://kitchen.example', 'Kitchen', 3)] }));
	});
	await page.reload();
	await page.locator('.server-rail.rail-right').waitFor();
	await open.room('general');
	const people = page.locator('.stub[data-panel-id="users"]');
	if (await people.getAttribute('aria-pressed') === 'true') await people.click();
	return [page.locator('.main-content .stage-bar'), page.locator('.server-rail .server-pill').last()];
};
