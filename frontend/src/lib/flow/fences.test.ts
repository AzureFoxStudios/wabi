import { describe, expect, test } from 'bun:test';
import { shouldPromoteLongMessage, createLongMessageExcerpt } from '../components/message/longMessagePreview';
import { plainWords } from '../forumPreview';
import { documentMarked, messageMarked } from '../markdown';
import { noteSnippet } from '../notes/snippet';
import { FLOW_EXAMPLES } from './examples';
import { MOST_MAPS, asBlock, flowAt, flowBlock, flowNamed, flowsAsWords, hasFlow, insideFence, outsideFlows, overFlow, putFlow, sketchOf, withTitle } from './fences';

const stall = FLOW_EXAMPLES.find((one) => one.key === 'stall')!.text;
const fenced = (source: string, mark = '```') => `${mark}flow\n${source}\n${mark}`;

describe('finding a map in a text', () => {
	test('only a block that says flow', () => {
		expect(hasFlow(fenced('A -> B'))).toBe(true);
		expect(hasFlow(fenced('A -> B', '~~~'))).toBe(true);
		expect(hasFlow('```flow my map\nA -> B\n```')).toBe(true);
		for (const text of ['flow', 'go with the flow', '```flowchart\nA\n```', '```js\nflow\n```', '`flow`']) {
			expect(hasFlow(text)).toBe(false);
			expect(flowsAsWords(text)).toBe(text);
			expect(outsideFlows(text)).toBe(text);
		}
	});
	test('the words around it stay, and other code stays', () => {
		const text = `Look:\n${fenced('title: Rain\nA -> B')}\nand\n\`\`\`js\nlet a = 1;\n\`\`\``;
		expect(flowsAsWords(text)).toBe('Look:\nRain\nand\n```js\nlet a = 1;\n```');
		expect(outsideFlows(text)).toBe('Look:\n\nand\n```js\nlet a = 1;\n```');
	});
	test('two maps are two maps, and one without an end goes to the end', () => {
		expect(flowsAsWords(`${fenced('title: One\nA -> B')}\nthen\n${fenced('title: Two\nA -> B')}`)).toBe('One\nthen\nTwo');
		expect(flowsAsWords('so\n```flow\ntitle: Open\nA -> B')).toBe('so\nOpen');
	});
	test('without a title it is the way through it', () => {
		expect(flowsAsWords(fenced('Rain -> Barrel -> Garden'))).toBe('Rain → Barrel → Garden');
		expect(flowsAsWords(fenced(''))).toBe('Flow map');
	});
	test('in a quote, in a list and with Windows line ends too, but not inside other code', () => {
		expect(flowsAsWords('> Look\n> ```flow\n> title: Rain\n> A -> B\n> ```\nand')).toBe('> Look\n> Rain\nand');
		expect(flowsAsWords('- ```flow\n  title: Rain\n  A -> B\n  ```\n- next')).toBe('- Rain\n- next');
		expect(flowsAsWords('1. one\n   ```flow\n   title: Rain\n   ```\n2. two')).toBe('1. one\n   Rain\n2. two');
		// The quote ends, and the map with it.
		expect(flowsAsWords('> ```flow\n> title: Rain\nafter')).toBe('> Rain\nafter');
		expect(flowsAsWords('Hi\r\n```flow\r\ntitle: Rain\r\nA -> B\r\n```\r\nand')).toBe('Hi\r\nRain\r\nand');
		const code = '````md\n```flow\nA -> B\n```\n````';
		expect(flowsAsWords(code)).toBe(code);
	});
	test('only the first few maps of a message are for free', () => {
		const wall = Array.from({ length: 300 }, () => fenced('a->b')).join('\n');
		expect(outsideFlows(wall).match(/a->b/g)!.length).toBe(300 - MOST_MAPS);
		expect(shouldPromoteLongMessage('text', wall)).toBe(true);
	});
	test('odd text does not hold it up', () => {
		const start = performance.now();
		for (const text of ['```flow\n'.repeat(3000), '```flow'.repeat(20000), `\`\`\`flow\n${' '.repeat(50000)}`, `\`\`\`flow\n${'\n   '.repeat(20000)}`, fenced('a->'.repeat(6000)), fenced(Array.from({ length: 300 }, (_, i) => `P${i} -> P${(i * 7) % 300} -> P${(i * 13) % 300}`).join('\n'))]) {
			flowsAsWords(text);
			outsideFlows(text);
			sketchOf(text);
		}
		expect(performance.now() - start).toBeLessThan(1500);
	});
});

describe('the small first picture', () => {
	test('takes the longest way, and does not run in circles', () => {
		expect(sketchOf('A -> B: 2 coins\nA -> C -> D\nD -> A').way).toEqual(['A', 'C', 'D']);
		expect(sketchOf('"Old -> new" -> B').way.length).toBeGreaterThan(0);
		expect(sketchOf('A -> A').way.length).toBeGreaterThan(0);
	});
	test('leaves out the lines of a visit and of influences', () => {
		expect(sketchOf('loop Visit:\n- Look -> Serve\nA -> B\nB ..> A: "asks"').way).toEqual(['A', 'B']);
	});
	test('every example has a title and a way', () => {
		for (const { text } of FLOW_EXAMPLES) {
			const { title, way } = sketchOf(text);
			expect(title).not.toBe('');
			expect(way.length).toBeGreaterThan(2);
		}
	});
});

describe('where text is shown', () => {
	test('chat and documents mark the block, with the lines unharmed', () => {
		const source = 'title: A & B <b>\nrule Slow: when Coins gets 18 a day, slow A to 1 in 5\nA -> B: 2 coins';
		for (const parser of [messageMarked, documentMarked]) {
			const html = String(parser.parse(fenced(source), { async: false }));
			expect(html).toBe('<pre class="language-flow"><code>title: A &amp; B &lt;b&gt;\nrule Slow: when Coins gets 18 a day, slow A to 1 in 5\nA -&gt; B: 2 coins</code></pre>');
		}
		expect(flowBlock('flowchart', 'x')).toBe(false);
		expect(flowBlock(undefined, 'x')).toBe(false);
	});
	test('a message that is only a big map stays in the room, one with a lot to read does not', () => {
		expect(stall.length).toBeGreaterThan(2000);
		expect(shouldPromoteLongMessage('text', `Look at this\n${fenced(stall)}`)).toBe(false);
		expect(shouldPromoteLongMessage('text', `${'word '.repeat(500)}\n${fenced(stall)}`)).toBe(true);
	});
	test('previews name it', () => {
		const text = `Look at this\n${fenced(stall)}`;
		for (const words of [createLongMessageExcerpt(text), plainWords(text), noteSnippet(text)]) {
			expect(words).toContain('The noodle stall');
			expect(words).not.toContain('->');
			expect(words).not.toContain('flow');
		}
	});
});

describe('putting a map into a text', () => {
	const map = 'Tap -> Bucket\n';
	const block = '```flow\nTap -> Bucket\n```';
	test('on lines of its own, wherever the cursor is', () => {
		expect(putFlow('', 0, 0, map)).toEqual({ text: block, cursor: block.length });
		expect(putFlow('Look at this', 12, 12, map).text).toBe(`Look at this\n\n${block}`);
		expect(putFlow('One\nTwo', 3, 3, map).text).toBe(`One\n\n${block}\n\nTwo`);
		expect(putFlow('One here two', 4, 8, map).text).toBe(`One \n\n${block}\n\n two`);
	});
	test('the map at the cursor is replaced, others stay', () => {
		const text = `Hi\n\n\`\`\`flow\nA -> B\n\`\`\`\n\nand\n\n\`\`\`flow\nC -> D\n\`\`\``;
		expect(flowAt(text, text.length)?.source).toBe('C -> D');
		expect(flowAt(text, 8)?.source).toBe('A -> B');
		expect(flowAt(text, 1)).toBeNull();
		expect(putFlow(text, 8, 8, map).text).toBe(`Hi\n\n${block}\n\nand\n\n\`\`\`flow\nC -> D\n\`\`\``);
		// What was just put in is what the next opening changes.
		const put = putFlow('Hi', 2, 2, map);
		expect(putFlow(put.text, put.cursor, put.cursor, 'E -> F').text).toBe('Hi\n\n```flow\nE -> F\n```');
	});
	test('a map in a quote or a list is changed where it stands', () => {
		const quote = 'Hi\n\n> ```flow\n> A -> B\n> ```\n\nand';
		expect(flowAt(quote, 16)?.source).toBe('A -> B');
		expect(putFlow(quote, 16, 16, 'C -> D\nD -> E').text).toBe('Hi\n\n> ```flow\n> C -> D\n> D -> E\n> ```\n\nand');
		const list = '- one\n  ```flow\n  A -> B\n  ```\n- two';
		const put = putFlow(list, 20, 20, 'C -> D');
		expect(put.text).toBe('- one\n  ```flow\n  C -> D\n  ```\n- two');
		expect(putFlow(put.text, put.cursor, put.cursor, 'A -> B').text).toBe(list);
		const first = '- ```flow\n  title: One\n  A -> B\n  ```';
		expect(overFlow(first, flowNamed(first, 'one')!, `New:\n\n${asBlock('C -> D')}`)).toBe('- New:\n  \n  ```flow\n  C -> D\n  ```');
	});
	test('a whole block that is pasted loses its fence, other text stays as it is', () => {
		expect(insideFence(`\n${block}\n`)).toBe('Tap -> Bucket\n');
		expect(insideFence('~~~ flow\nTap -> Bucket\n~~~')).toBe('Tap -> Bucket\n');
		expect(insideFence(`Look:\n${block}`)).toBe(`Look:\n${block}`);
		expect(insideFence(map)).toBe(map);
	});
	test('backticks in a map do not end it', () => {
		const odd = 'A -> B: 1 ```x```\n```\nB -> C';
		expect(flowAt(asBlock(odd), 0)?.source).toBe(odd);
		expect(insideFence(asBlock(odd))).toBe(`${odd}\n`);
	});
	test('nor does an endless line that looks like a fence', () => {
		const start = performance.now();
		for (const sign of ['~', '`']) for (const end of ['`', 'x', '']) flowsAsWords(`\`\`\`flow\nA -> B\n\`\`\`\n${sign.repeat(200_000)}${end}`);
		expect(performance.now() - start).toBeLessThan(500);
	});
	test('one endless line holds nobody up', () => {
		const start = performance.now();
		expect(sketchOf(`a->b${':'.repeat(190_000)}"`).way).toEqual(['a', 'b']);
		expect(performance.now() - start).toBeLessThan(200);
	});
	test('a map is found by its name, and gets a new one', () => {
		const page = `Text\n\n\`\`\`flow\ntitle: The $1 stall\nA -> B\n\`\`\`\n`;
		const found = flowNamed(page, 'the $1 STALL')!;
		expect(page.slice(found.from, found.to)).toBe('```flow\ntitle: The $1 stall\nA -> B\n```');
		expect(flowNamed(page, '')).toBeNull();
		expect(withTitle(found.source, ' New  $& name ')).toBe('title: New $& name\nA -> B\n');
		expect(withTitle('A -> B', '')).toBe('A -> B\n');
	});
});
