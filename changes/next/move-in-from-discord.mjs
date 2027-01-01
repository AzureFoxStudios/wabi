import { discordTemplates, TEMPLATE_LINK } from '../../frontend/scripts/discord-template-fixture.mjs';

export const look = { as: 'mira', width: 1100, height: 1200 };
export default async ({ page, open }) => {
	await discordTemplates(page);
	await open.admin('Channels');
	const panel = page.locator('.community-setup');
	await panel.getByRole('button', { name: 'Move in from Discord', exact: true }).click();
	await panel.getByLabel('Link of your server template').fill(TEMPLATE_LINK);
	await panel.getByRole('button', { name: 'Show me what it makes', exact: true }).click();
	await panel.getByLabel('Did everybody get the same role when they came in?').selectOption('Member');
	await panel.getByLabel(/^Take along/).uncheck();
	const rows = panel.locator('.row');
	await rows.nth(4).waitFor();
	return [panel.locator('.ways'), rows.nth(4)];
};
