/** Somebody in the call whose media is not there is told apart from somebody who is just quiet. */
import { expect, mock, test } from 'bun:test';
import { readable } from 'svelte/store';
import { registerSvelteServerPlugin } from '../../../test/svelteServerPlugin';

registerSvelteServerPlugin();
// The whole call engine, for one flag.
mock.module('$lib/calling', () => ({ isMuted: readable(false) }));
(await import('$lib/i18n')).initI18n();
const { render } = await import('svelte/server');
const { default: Grid } = await import('./CallParticipantGrid.svelte');

const stream = {} as MediaStream;
const tile = (id: string, extra: object = {}) => ({ id: `avatar:${id}`, participantId: id, label: id, kind: 'avatar', stream, isLocal: false, isMuted: false, ...extra });
const stage = (tiles: object[], layoutTemplate: string, heroIds: string[] = []): string =>
	render(Grid as never, { props: {
		orderedTiles: tiles, heroIds, layoutTemplate, pinnedTileIds: [], isSpeaking: () => false, onPin() {},
		personOf: () => ({ avatarUrl: null, color: undefined, initial: 'N' }), presenterOverlayVisible: false, activePresenterOverlayTileId: '',
		presenterOverlayTool: 'pen', presenterOverlayColor: '', presenterOverlayStrokeWidth: 1, presenterOverlayElementsByTile: {},
		onPresenterOverlayChange() {}, onPresenterOverlayActivate() {}
	} } as never).body;
const count = (html: string) => html.match(/Disconnected/g)?.length ?? 0;

for (const [name, template, heroes] of [['the room', 'floating-bubbles', []], ['even tiles', 'grid', []], ['a strip under a big one', 'hero', ['avatar:theo']]] as const) {
	test(`${name}: only the one without media is marked`, () => {
		const people = [tile('theo'), tile('nora', { stream: null, isMuted: true }), tile('local', { isLocal: true, stream: null })];
		expect(count(stage(people, template, [...heroes]))).toBe(1);
		expect(count(stage([tile('theo')], template, [...heroes]))).toBe(0);
		// Over the server nobody has a stream of their own: the call says that this person is in it.
		expect(count(stage([tile('theo'), tile('nora', { stream: null, listed: true })], template, [...heroes]))).toBe(0);
	});
}
