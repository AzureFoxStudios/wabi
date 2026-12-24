// The parts of the relay proof that need no relay, against published or
// separately computed values; and the short proof itself where coturn is
// installed. Without coturn that one test is skipped, never passed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { coturnVersion, mintCredential, PROOF_ONLY_LINES, renderConfig, SKIPPED } from '../lib/local-coturn.mjs';
import { decodeAddress, decodeMessage, encodeAddress, encodeAttribute, encodeMessage, longTermKey, messageType, METHOD } from '../turn-credential-lifetime-proof.mjs';

const file = path => fileURLToPath(new URL(path, import.meta.url));
const PROOF = file('../turn-credential-lifetime-proof.mjs');

test('the password is the one the server hands out', () => {
	// python3: base64(hmac.new(b"fixture-secret", b"1700007200:42", "sha1").digest())
	assert.deepEqual(mintCredential('fixture-secret', 42, 1_700_007_200), { username: '1700007200:42', credential: 'iCMLPcvViWjvosXxYV0H2YtBLBA=' });
});

test('a signed request is byte for byte the sample of RFC 5769, section 2.4', () => {
	const [username, realm, nonce] = ['マトリックス', 'example.org', 'f//499k954d6OL34oL9FSTvy64sA'];
	const message = encodeMessage(0x0001, Buffer.from('78ad3433c6ad72c029da412e', 'hex'),
		[encodeAttribute(0x0006, Buffer.from(username)), encodeAttribute(0x0015, Buffer.from(nonce)), encodeAttribute(0x0014, Buffer.from(realm))],
		longTermKey(username, realm, 'TheMatrIX'));
	assert.equal(message.subarray(0, 4).toString('hex'), '00010060');
	assert.equal(message.subarray(-20).toString('hex'), 'f67024656dd64a3e02b8e0712e85c9a28ca89666');
	assert.equal(String(decodeMessage(message).attributes.get(0x0014)), realm);
});

test('message types and addresses are written as RFC 5766 and RFC 5389 say', () => {
	assert.deepEqual([messageType(METHOD.allocate, 'request'), messageType(METHOD.allocate, 'error'), messageType(METHOD.data, 'indication'), messageType(METHOD.channel, 'success')], [0x0003, 0x0113, 0x0017, 0x0109]);
	assert.equal(encodeAddress('192.0.2.1', 32853).toString('hex'), '0001a147e112a643'); // RFC 5769, section 2.2
	assert.deepEqual(decodeAddress(encodeAddress('127.0.0.2', 49160)), { address: '127.0.0.2', port: 49160 });
});

test('the proof runs the repository\'s own relay settings, on this computer only', () => {
	const template = readFileSync(file('../../turn-server/turnserver.conf.template'), 'utf8');
	const made = renderConfig(template, { secret: 'fixture-secret', port: 40000, directory: '/nowhere', extra: ['stale-nonce=7'] }).split('\n');
	const changed = /^(listening-port|log-file|external-ip|realm|static-auth-secret)=/;
	for (const line of template.split('\n').filter(line => line && !changed.test(line))) assert.ok(made.includes(line), line);
	for (const line of [...PROOF_ONLY_LINES, 'external-ip=127.0.0.1', 'stale-nonce=7']) assert.ok(made.includes(line), line);
	assert.ok(PROOF_ONLY_LINES.includes('listening-ip=127.0.0.1') && PROOF_ONLY_LINES.includes('relay-ip=127.0.0.1'));
	assert.throws(() => renderConfig('realm=${SOMETHING_NEW}', { secret: 'x', port: 1, directory: '/nowhere' }), /SOMETHING_NEW/);
});

test('without coturn both proofs say "skipped" and do not end like a success', () => {
	for (const script of [PROOF, file('../../frontend/scripts/turn-relay-lifetime-browser-proof.mjs')]) {
		const run = spawnSync(process.execPath, [script], { encoding: 'utf8', env: { ...process.env, TURNSERVER: '/nowhere/turnserver' } });
		assert.equal(run.status, SKIPPED);
		assert.match(run.stderr, /SKIPPED, NOT PASSED/);
		assert.doesNotMatch(run.stdout, /PROVED/);
	}
});

test('an open relay connection outlives its password on a real coturn', { skip: coturnVersion() ? false : 'coturn is not installed here, so this was not proved' }, () => {
	const run = spawnSync(process.execPath, [PROOF, '--password-seconds', '10', '--seconds', '25'], { encoding: 'utf8', timeout: 300_000 });
	assert.equal(run.status, 0, run.stderr);
	assert.match(run.stdout, /PROVED: an open relay connection outlives its password/);
});
