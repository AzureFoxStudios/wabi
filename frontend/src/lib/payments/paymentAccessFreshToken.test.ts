import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// Owner answer 39 (2026-12-10): GET /api/payments/access answers only a caller
// with an account credential. The store must renew an expired access token
// before it reads one, and must not ask the server without a token (the
// server answers 401 and the payment UI stays hidden either way). Read as text
// so the order is pinned without a browser or a live refresh.

const source = readFileSync(new URL('./paymentAccessStore.ts', import.meta.url), 'utf8');

function refreshBody(): string {
	const start = source.indexOf('export function refreshPaymentAccess(');
	expect(start).toBeGreaterThanOrEqual(0);
	const end = source.indexOf('\n}\n', start);
	expect(end).toBeGreaterThan(start);
	return source.slice(start, end);
}

describe('refreshPaymentAccess sends only a fresh account credential', () => {
	test('renews the access token before reading it', () => {
		const body = refreshBody();
		const renew = body.indexOf('await ensureFreshAccessToken(');
		const read = body.indexOf('getAuthToken(');
		expect(renew).toBeGreaterThanOrEqual(0);
		expect(read).toBeGreaterThan(renew);
	});

	test('does not call getPaymentAccess when there is no token', () => {
		const body = refreshBody();
		const guard = body.search(/if\s*\(\s*token\s*\)\s*\{/);
		const call = body.indexOf('getPaymentAccess(');
		expect(guard).toBeGreaterThanOrEqual(0);
		expect(call).toBeGreaterThan(guard);
		expect(body).not.toContain('getPaymentAccess(null');
		// Without a token the store lands on the fail-closed snapshot.
		expect(body).toContain('resolvePaymentAccessSnapshot(policy, token, actor)');
	});
});
