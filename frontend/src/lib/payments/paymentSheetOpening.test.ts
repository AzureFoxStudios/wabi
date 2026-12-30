import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');

// The sheet asked for its data in effects that waited for the answers: where the line refused them, it
// asked again without end. One effect per opening, and it depends on nothing it changes.
test('the payment sheet asks for its data once, as it opens', () => {
	const effects = [...read('./PaymentSheetImpl.svelte').matchAll(/\$effect\(\(\) => \{\n([^]*?)\n\t\}\);/g)].map((match) => match[1]);
	for (const ask of ['loadProviders()', 'refreshAccessStatus()', 'loadPaymentAccountLinks()']) {
		const asking = effects.filter((body) => body.includes(ask));
		expect(asking).toHaveLength(1);
		expect(asking[0]).toMatch(/if \(!isOpen\) return;\s*untrack\(/);
	}
});

test('a chat opens without the payment sheet, and says so when it cannot be loaded', () => {
	const part = read('./ConversationPayment.svelte');
	expect(part).toMatch(/await import\('\.\/PaymentSheet\.svelte'\)[^]*?catch[^]*?payment_sheet\.not_loaded/);
	for (const view of ['Chat', 'DMMessageView', 'DmConversationView']) {
		const source = read(`../components/${view}.svelte`);
		expect(source).not.toMatch(/from '\$lib\/payments\/PaymentSheet\.svelte'/);
		expect(source).toMatch(/\{#key \w+\}\s*<ConversationPayment/);
	}
});
