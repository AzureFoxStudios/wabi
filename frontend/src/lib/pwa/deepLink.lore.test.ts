import { expect, mock, test } from 'bun:test';
import { writable } from 'svelte/store';
const channels = writable<any[]>([]);
const opened: unknown[] = [];
let server = 'https://wabi.test';
mock.module('$app/environment', () => ({ browser: true }));
mock.module('$lib/channelStore', () => ({ channels }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => server }));
mock.module('$lib/navigateToRef', () => ({ navigateToRef: async (target: unknown) => { opened.push(target); } }));
mock.module('$lib/layoutStore', () => ({ layoutStore: {} }));
mock.module('$lib/socket', () => ({ joinChannel: async () => {} }));
mock.module('$lib/socketConnection', () => ({ connected: writable(false) }));
mock.module('$lib/channelNavigation', () => ({ openChannel: () => {} }));
mock.module('$lib/pendingServerNavigation', () => ({ consumePendingChannelNavigation: () => null }));
const { applyWabiNavTarget, parseWabiNavFromSearch } = await import('./deepLink');
test('a fresh Lore file link waits for the authenticated project snapshot and opens once', async () => {
 const target = {kind:'lore_file' as const, channelId:'project', filePath:'proof/file.txt'};
 applyWabiNavTarget(target);
 expect(opened).toEqual([]);
 channels.set([{id:'other',type:'lore'}]);
 expect(opened).toEqual([]);
 channels.set([{id:'project',type:'lore'}]);
 await Promise.resolve();
 expect(opened).toEqual([target]);
 channels.set([{id:'project',type:'lore'}]);
 await Promise.resolve();
 expect(opened).toHaveLength(1);
});
test('a pending Lore link cannot cross into another server', async () => {
 channels.set([]);
 applyWabiNavTarget({kind:'lore_file',channelId:'project',filePath:'file'});
 server='https://another.test';
 channels.set([{id:'project',type:'lore'}]);
 await Promise.resolve();
 expect(opened).toHaveLength(1);
});
test('Lore search links reject missing identity and parent traversal', () => {
 expect(parseWabiNavFromSearch('?wabiNav=lore_file&channelId=project&path=proof%2Ffile.txt')).toEqual({kind:'lore_file',channelId:'project',filePath:'proof/file.txt'});
 expect(parseWabiNavFromSearch('?wabiNav=lore_file&channelId=project&path=..%2Ffile')).toBeNull();
});

test('wiki citations wait for the right room and cannot jump servers or traverse paths', async () => {
 const target = {kind:'wiki_page' as const, channelId:'handbook', pageId:'page_12'};
 expect(parseWabiNavFromSearch('?wabiNav=wiki_page&channelId=handbook&pageId=page_12')).toEqual(target);
 expect(parseWabiNavFromSearch('?wabiNav=wiki_page&channelId=handbook&pageId=..%2Froom')).toBeNull();
 opened.length=0;
 channels.set([{id:'handbook', type:'text'}]);
 applyWabiNavTarget(target);
 await Promise.resolve();
 expect(opened).toHaveLength(0);
 channels.set([{id:'handbook', type:'wiki'}]);
 await Promise.resolve();
 expect(opened).toEqual([target]);
 applyWabiNavTarget(target);
 server='https://other.test';
 await Promise.resolve();
 expect(opened).toHaveLength(1);
});

test('a Discussion concept opens exactly one Gallery work in a visible project', async () => {
 const target = {kind:'gallery_work' as const, channelId:'ch_4', workId:'album-alb_3-item-item_1'};
 const url = '?wabiNav=gallery_work&channelId=ch_4&workId=album-alb_3-item-item_1';
 expect(parseWabiNavFromSearch(url)).toEqual(target);
 expect(parseWabiNavFromSearch(url + '%2Fother')).toBeNull();
 expect(parseWabiNavFromSearch(url.replace('ch_4',''))).toBeNull();
 opened.length = 0;
 channels.set([{id:'ch_4', type:'text'}, {id:'other', type:'planning'}]);
 applyWabiNavTarget(target);
 await Promise.resolve();
 expect(opened).toEqual([]);
 channels.set([{id:'ch_4', type:'planning'}]);
 await Promise.resolve();
 channels.set([{id:'ch_4', type:'planning'}]);
 expect(opened).toEqual([target]);
 applyWabiNavTarget(target);
 server = 'https://switched.test';
 await Promise.resolve();
 expect(opened).toHaveLength(1);
});
