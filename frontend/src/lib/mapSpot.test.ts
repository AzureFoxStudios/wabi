import { expect, test } from 'bun:test';
import { marked } from 'marked';
import { forumShareNavigation, readShareLink } from './forumReferences';
import { isSpotLink, readSpot, spotLink, spotMessage, spotName } from './mapSpot';
import { extractUrls } from './components/message/messageItemUtils';
import { planLinkEmbeds } from './components/message/linkEmbedPolicy';

const SERVER = 'https://wabi.test';
const shop = { latitude: 13.756331, longitude: 100.501765, zoom: 17, name: 'Som Tam Nua' };

test('a link opens the same spot, with its name', () => {
	const link = spotLink(shop, SERVER);
	expect(link).toBe('https://wabi.test/c/?ref=spot#13.75633,100.50177,17,Som%20Tam%20Nua');
	expect(readSpot(new URL(link))).toEqual({ latitude: 13.75633, longitude: 100.50177, zoom: 17, name: 'Som Tam Nua' });
	expect(readShareLink(new URL(link))).toEqual({ kind: 'spot', spot: readSpot(new URL(link))! });
	expect(forumShareNavigation(link, SERVER)).toEqual({ kind: 'spot', spot: readSpot(new URL(link))! });
});

test('the server that hands out the page learns neither the spot nor its name', () => {
	const { pathname, search } = new URL(spotLink(shop, SERVER));
	expect(pathname + search).toBe('/c/?ref=spot');
});

test('names of every kind survive the way through a message', () => {
	for (const name of ['ร้านก๋วยเตี๋ยวเรือ', "Joe's (old) [Bar] & Grill, no. 7.", '50% off_*wow*~!', '東京駅', 'a#b?c=d/e\\f', 'Café 🍜']) {
		const link = spotLink({ ...shop, name }, SERVER);
		const html = marked.parse(spotMessage(name, link), { async: false });
		const href = /href="([^"]*)"/.exec(html)?.[1].replaceAll('&amp;', '&');
		expect(readSpot(new URL(href!))?.name).toBe(name);
		expect(html.match(/<a /g)).toHaveLength(1);
		// Pasted alone, with a full stop behind it.
		expect(readSpot(new URL(extractUrls(`Look: ${link}.`)[0]))?.name).toBe(name);
	}
});

test('a name cannot hide what it is or run over the card', () => {
	const read = (name: string) => readSpot(new URL(`${SERVER}/c/?ref=spot#1,2,3,${encodeURIComponent(name)}`))!.name;
	expect(read('\u202egnp.exe\n\nBank')).toBe('gnp.exe Bank');
	expect([...read('ก'.repeat(500))]).toHaveLength(80);
	expect(readSpot(new URL(`${SERVER}/c/?ref=spot#1,2,3,%E0%B8`))).toMatchObject({ latitude: 1, name: '' });
});

test('what is no spot on earth opens nothing', () => {
	for (const hash of ['', '#', '#91,0', '#0,181', '#a,b', '#1', '#1,2,3,x'.replace('1', 'NaN')]) {
		expect(readSpot(new URL(`${SERVER}/c/?ref=spot${hash}`))).toBeNull();
		expect(readShareLink(new URL(`${SERVER}/c/?ref=spot${hash}`))).toBeNull();
	}
	expect(isSpotLink('https://wabi.test/c/room?ref=spot#1,2')).toBe(false);
	expect(readSpot(new URL(`${SERVER}/c/?ref=spot#-33.9,18.4`))).toEqual({ latitude: -33.9, longitude: 18.4, zoom: 16, name: '' });
});

test('no server is asked what a spot looks like', () => {
	const context = { keepOnDevice: false, spotifyControlsEnabled: false, youtubeQueueChannel: false };
	expect(planLinkEmbeds(spotMessage('Som Tam Nua', spotLink(shop, SERVER)), context)).toEqual([]);
	expect(planLinkEmbeds('https://example.org/a', context)).toHaveLength(1);
});

test('a name nobody can see is no name', () => {
	for (const nothing of ['\u200b', '\ufeff \u00ad', '[]', '...', '\u061c']) expect(spotName(nothing)).toBe('');
	expect(spotName('🍜')).toBe('🍜');
	expect(spotMessage('<>', 'https://wabi.example/c/', 'A spot on the map')).toBe('[A spot on the map](https://wabi.example/c/)');
});
