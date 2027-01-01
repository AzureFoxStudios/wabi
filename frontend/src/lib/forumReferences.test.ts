import { describe, test, expect } from 'bun:test';
import { forumReferenceEntities, forumShareNavigation, readShareLink } from './forumReferences';
describe('Forum references', () => {
 const record = {kind:'wiki_page' as const,id:'page-1',slug:'guide',title:'Guide',channelId:'wiki'};
 test('resolves copied references but leaves code and unknown references literal', () => {
  const text='Read ^w/guide, `^w/guide`\n```text\n^w/guide\n```\n^w/missing';
  const entities=forumReferenceEntities(text, token=>token==='w/guide'?record:null);
  expect(entities).toHaveLength(1); expect(text.slice(entities[0].start,entities[0].end)).toBe('^w/guide');
 });
 test('ignores escaped tokens, tilde fences, unclosed fences and existing link targets', () => {
  for (const text of ['\\^w/guide', '~~~text\n^w/guide\n~~~', '```text\n^w/guide', '[link](https://example.test/^w/guide)', '``^w/guide``']) expect(forumReferenceEntities(text, () => record)).toEqual([]);
 });
 test('routes each supported shared object link', () => {
  for(const [kind,key] of [['forum_post','postId'],['wiki_page','pageId'],['gallery_work','workId'],['place','placeId']]) {
   expect(forumShareNavigation(`/c/channel?ref=${kind}%3Aid`, 'https://wabi.chat')).toMatchObject({kind,[key]:'id'});
  }
 });
 test('rejects foreign origins, malformed paths and unsupported references', () => {
  for(const href of ['https://other.test/c/x?ref=wiki_page:id','javascript:alert(1)','/c/%zz?ref=wiki_page:id','/c/x?ref=unknown:id','/c/x?ref=wiki_page:']) expect(forumShareNavigation(href,'https://wabi.chat')).toBeNull();
 });
});
test('copied forum, wiki, image and map references retain their target kinds', () => {
 const kinds = {'f/thread':'forum_post','w/page':'wiki_page','g/image':'gallery_work','m/place':'place'} as const;
 const text='^f/thread ^w/page ^g/image ^m/place';
 const entities=forumReferenceEntities(text,token=>token in kinds?{kind:kinds[token as keyof typeof kinds],id:token,slug:token.split('/')[1],title:token,channelId:'channel'}:null);
 expect(entities.map(entity=>entity.kind)).toEqual(['forum_post','wiki_page','gallery_work','place']);
});
test('Lore file links keep authenticated project identity and path',()=>{
 expect(forumShareNavigation('/?wabiNav=lore_file&channelId=ch_abc&path=proof%2Ffile.txt','https://wabi.chat')).toEqual({kind:'lore_file',channelId:'ch_abc',filePath:'proof/file.txt'});
 for(const url of ['https://other.test/?wabiNav=lore_file&channelId=ch_abc&path=x','/?wabiNav=lore_file&channelId=ch_abc&path=../secret','/?wabiNav=lore_file&path=x']) expect(forumShareNavigation(url,'https://wabi.chat')).toBeNull();
});

test('copied references display the object title while keeping canonical source offsets', () => {
 const text='See ^g/image';
 const [ref]=forumReferenceEntities(text,()=>({kind:'gallery_work',id:'work',slug:'image',title:'My sketch.png',channelId:'gallery'}));
 expect(ref.displayText).toBe('My sketch.png');
 expect(text.slice(ref.start,ref.end)).toBe('^g/image');
});

import { loreLineRange, MAX_LINKED_LINES } from './forumReferences';
describe('linked code sections', () => {
 test('a lines range rides on the lore link; no range means no key', () => {
  expect(forumShareNavigation('/?wabiNav=lore_file&channelId=ch_abc&path=src%2Fa.ts&lines=40-72','https://wabi.chat')).toEqual({kind:'lore_file',channelId:'ch_abc',filePath:'src/a.ts',lines:{start:40,end:72}});
  expect(forumShareNavigation('/?wabiNav=lore_file&channelId=ch_abc&path=src%2Fa.ts','https://wabi.chat')).toEqual({kind:'lore_file',channelId:'ch_abc',filePath:'src/a.ts'});
 });
 test('single lines, bad ranges and huge ranges are handled', () => {
  expect(loreLineRange('12')).toEqual({lines:{start:12,end:12}});
  for (const bad of ['0-3','9-2','a-b','', null, undefined, '1-2-3']) expect(loreLineRange(bad as any)).toEqual({});
  expect(loreLineRange('1-99999').lines).toEqual({start:1,end:MAX_LINKED_LINES});
 });
});

test('an address is a copied link only when it names something this app can open', () => {
 const read = (path: string) => readShareLink(new URL(path, 'https://wabi.test'));
 expect(read('/c/ch_4?ref=gallery_work%3Aalbum-alb_3-item-item_1')).toEqual({kind:'gallery_work',channelId:'ch_4',workId:'album-alb_3-item-item_1'});
 expect(read('/c/ch_4?ref=wiki_page%3Apage_2')).toEqual({kind:'wiki_page',channelId:'ch_4',pageId:'page_2'});
 expect(read('/c/ch_4?ref=project_card%3Atask_auto_2')).toEqual({kind:'project_card',channelId:'ch_4',taskId:'task_auto_2'});
 // What is kept in this browser only: no room, and a day has to be one.
 for (const [what, id] of [['note','4a3e6f0e-8d0f-4c7c-9d7a-1c2b3a4d5e6f'],['task','1767100000000-ab12cd34e'],['event','1767100000000-x1'],['day','2026-12-31'],['project','1767100000000-p1'],['journal','1767100000000-j1']]) expect(read(`/c/?ref=${what}%3A${id}`)).toEqual({kind:'own',what,id} as any);
 for (const path of ['/c/?ref=day%3A2026-02-31','/c/?ref=day%3Atoday','/c/?ref=note%3Aa%2Fb','/c/?ref=project_card%3Ax']) expect(read(path)).toBeNull();
 // A place belongs to no room, and the router turns `/c/` into `/c`.
 for (const path of ['/c/?ref=place%3Ashed','/c?ref=place%3Ashed']) expect(read(path)).toEqual({kind:'place',placeId:'shed'});
 for (const path of ['/','/c/ch_4','/c/ch_4?ref=gallery_work%3Awork_1','/c/ch_4?ref=gallery_work%3Aalbum-a-item-b%2F..%2Fc','/c/ch_4/more?ref=forum_post%3Aid','/c/?ref=forum_post%3Aid','/c/%zz?ref=forum_post%3Aid','/c/ch_4?ref=user%3A7','/calls?ref=place%3Ashed','/other/c/ch_4?ref=place%3Ashed']) expect(read(path)).toBeNull();
});
