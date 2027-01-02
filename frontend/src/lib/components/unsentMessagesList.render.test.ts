/** Settings › Storage lists what the server does not have, also when its room is not here. */
import { expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { mine, openPage, settle } from '../../../test/lineFixture';
import { registerSvelteServerPlugin } from '../../../test/svelteServerPlugin';

registerSvelteServerPlugin();
const { render } = await import('svelte/server');
const { channels } = await import('$lib/channelStore');
const { editMessage } = await import('$lib/messageEdits');
const { default: UnsentMessagesList } = await import('./UnsentMessagesList.svelte');

const list = (): string => render(UnsentMessagesList as never, { props: {} } as never).body.split(/<[^>]*>/).join(' ').replace(/\s+/g, ' ').trim();

test('a room is called gone only when the list of rooms is here and it is not in it', async () => {
	const line = await openPage([mine('m1', 'Dinner at eight')]);
	await editMessage('hall', 'm1', 'Dinner at nine');
	line.receive('edit-error', { messageId: 'm1', code: 'muted', error: 'Muted.' });
	await settle();
	const edit = 'Dinner at nine The edit was not saved. You are muted here. Copy Discard';
	expect(list()).toBe(`hall ${edit} Show`);
	const rooms = get(channels);
	channels.set([]);
	expect(list()).toBe(`A room whose name isn’t loaded yet ${edit}`);
	channels.set(rooms.filter(({ id }) => id !== 'hall'));
	expect(list()).toBe(`A room you can’t open any more ${edit}`);
});
