import { runInPage } from '../../frontend/scripts/smoke-shell.mjs';

/** A message out of an encrypted chat, opened in the Reader and written on. Then somebody presses Share. */
export default async ({ page, open, world }) => {
	await open.chat('Nora Ellis');
	await runInPage(page, (roomId) => import('/src/lib/readerWorkspace.ts').then(({ openReaderPost }) => openReaderPost({
		title: 'Ideas for the ending',
		keyTitle: 'Message from Nora Ellis',
		content: '# Ideas for the ending\n\nThe keeper never left. The light was for us.\n\n- The boat comes back empty\n- The last letter is from Ida\n- Nobody says it out loud',
		messageId: 'made-up-ending',
		remoteMedia: false,
		post: { author: 'Nora Ellis', at: Date.now(), roomId, room: 'Nora Ellis', messageId: 'made-up-ending', pictures: [], kept: 'encrypted-message' }
	})), world.chats['Nora Ellis']);
	await page.getByRole('button', { name: 'Edit, suggest or comment' }).click();
	await page.getByRole('button', { name: 'Edit', exact: true }).click();
	await page.getByLabel('Document content').fill('# Ideas for the ending\n\nThe keeper never left. The light was for us.\n\n- The boat comes back empty\n- The last letter is from Ida\n- Nobody says it out loud\n- We hear the horn once more');
	await page.getByRole('button', { name: 'Share', exact: true }).click();
	await page.locator('.reader-remote-notice').waitFor();
	return [page.locator('.reader-document-bar'), page.locator('.reader-remote-notice')];
};
