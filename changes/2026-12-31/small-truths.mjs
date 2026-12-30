export default async ({ page, open }) => {
	await open.room('general');
	const line = (text) => page.locator('[data-message-id]').filter({ hasText: text }).first();
	return [line('you will hear it'), line('then you sit in the Loud Room')];
};
