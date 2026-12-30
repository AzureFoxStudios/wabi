import { describe, expect, test } from 'bun:test';
import { shouldPromoteLongMessage, createLongMessageExcerpt } from '../components/message/longMessagePreview';
import { plainWords } from '../forumPreview';
import { documentMarked, messageMarked } from '../markdown';
import { noteSnippet } from '../notes/snippet';
import { FLOW_EXAMPLES } from './examples';
import { flowBlock, flowsAsWords, hasFlow, outsideFlows, sketchOf } from './fences';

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
