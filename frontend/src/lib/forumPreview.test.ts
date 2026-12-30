import {test,expect} from 'bun:test';
import {canPreviewLoreText,clip,loreTextExcerpt,plainWords,wikiCardExcerpt} from './forumPreview';
test('automatic Lore previews accept bounded source/text and leave binary or oversized files to the viewer',()=>{
 expect(canPreviewLoreText('src/main.rs',65536)).toBe(true);
 for(const [path,bytes] of [['a.rs',65537],['photo.png',100],['archive.zip',100],['a.txt',-1],['a.txt',NaN]] as const) expect(canPreviewLoreText(path,bytes)).toBe(false);
});
test('file excerpts bound lines and characters without interpreting reference or HTML syntax',()=>{
 const source='<script>alert(1)</script> ^w/guide\n'+Array.from({length:20},(_,i)=>`line ${i}`).join('\n');
 expect(loreTextExcerpt(source).split('\n')).toHaveLength(12);
 expect(loreTextExcerpt(source)).toStartWith('<script>alert(1)</script> ^w/guide');
 expect(loreTextExcerpt('x'.repeat(2000))).toHaveLength(1600);
});

test('Wiki cards omit image markup and destinations while retaining linked titles',()=>{
 expect(wikiCardExcerpt('# Guide\n A **wetland**. ![Screenshot](https://example.com/image.png) [Read more](https://example.com)')).toBe('Guide A wetland. Read more');
 expect(wikiCardExcerpt('It was ||the **butler**||, a || b')).toBe('It was •••, a || b');
 expect(wikiCardExcerpt('Look: ||```js\nboat || 1\n```|| and `a || b` or ||c||')).toBe('Look: ••• and a || b or •••');
 expect(wikiCardExcerpt('x'.repeat(200))).toHaveLength(180);
});

test('a post in a list is plain words: no table rules, list dashes, marks or link targets',()=>{
 expect(plainWords('**Two** ways:\n\n| Way | For it |\n|---|---|\n| One server | Simple |\n\n- first\n- second\n\n> quoted `code`')).toBe('Two ways: Way For it One server Simple first second quoted code');
 expect(plainWords('See [[Closing the day]] and [[Bills|the bills]].')).toBe('See Closing the day and the bills.');
 expect(plainWords('A well-known 3-way - really')).toBe('A well-known 3-way - really');
});
test('a cut ends at a word and says that it was cut',()=>{
 expect(clip('short',10)).toBe('short');
 expect(clip('The first person, in the shop, turns the sign',20)).toBe('The first person…');
 expect(clip('x'.repeat(50),10)).toBe('x'.repeat(9)+'…');
});
