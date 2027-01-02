export default async ({ page, open }) => {
	await open.room('general');
	// The connection goes. What is written now waits on the device.
	await page.context().setOffline(true);
	await page.evaluate(async () => {
		const { getSocket } = await import('/src/lib/socketConnection.ts');
		getSocket()?.io.engine.close();
	});
	const field = page.locator('.main-content textarea.composer__input');
	const waiting = page.locator('.message').filter({ hasText: 'Queued' });
	for (const words of ['Ten minutes late, sorry', 'Start without me']) {
		await field.fill(words);
		await field.press('Enter');
		await waiting.filter({ hasText: words }).waitFor();
	}
	return [waiting.first(), waiting.last()];
};
