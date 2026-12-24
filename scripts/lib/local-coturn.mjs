// A real coturn on this machine only, started for a proof and removed again.
// It uses the repository's own turn-server/turnserver.conf.template. The few
// lines a loopback test needs are listed in PROOF_ONLY_LINES, so a reader can
// see what differs from an installed relay.
import { spawn, spawnSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEMPLATE = fileURLToPath(new URL('../../turn-server/turnserver.conf.template', import.meta.url));

/** Exit code for "nothing was proved because coturn is missing". Never 0. */
export const SKIPPED = 77;
export const SKIP_TEXT = 'SKIPPED, NOT PASSED: no coturn ("turnserver") on this computer, so nothing was proved. On Ubuntu or Debian: apt-get install coturn';

/** The same password the server hands out (generate_turn_password in api/auth.rs). */
export function mintCredential(secret, userId, expiry) {
	const username = `${expiry}:${userId}`;
	return { username, credential: createHmac('sha1', secret).update(username).digest('base64') };
}

/** The version text, or null when coturn is not installed. */
export function coturnVersion(program = process.env.TURNSERVER || 'turnserver') {
	const result = spawnSync(program, ['--version'], { encoding: 'utf8' });
	if (result.error) return null;
	return `${result.stdout}${result.stderr}`.match(/\d+\.\d+\.\d+\S*/)?.[0] ?? 'version not reported';
}

export function renderConfig(template, { secret, port, directory, extra = [] }) {
	const values = { TURN_EXTERNAL_IP: '127.0.0.1', TURN_REALM: 'relay.test', TURN_HMAC_KEY: secret };
	const text = template
		.replace(/\$\{(\w+)\}/g, (_, name) => {
			if (!(name in values)) throw new Error(`the relay template has a new value this proof does not know: ${name}`);
			return values[name];
		})
		.replace(/^listening-port=.*$/m, `listening-port=${port}`)
		.replace(/^log-file=.*$/m, `log-file=${path.join(directory, 'turn.log')}`);
	return [text.trimEnd(), '# Proof only: everything stays on this computer.', ...PROOF_ONLY_LINES,
		`pidfile=${path.join(directory, 'turn.pid')}`, `userdb=${path.join(directory, 'turn.db')}`, ...extra, ''].join('\n');
}

export const PROOF_ONLY_LINES = [
	'listening-ip=127.0.0.1', 'relay-ip=127.0.0.1',
	'allow-loopback-peers', 'allowed-peer-ip=127.0.0.1-127.0.0.9',
	'no-tls', 'no-dtls', 'no-cli', 'simple-log', 'verbose',
];

async function freePort() {
	for (let attempt = 0; attempt < 20; attempt++) {
		const tcp = net.createServer();
		await new Promise((resolve, reject) => tcp.once('error', reject).listen(0, '127.0.0.1', resolve));
		const { port } = tcp.address();
		const udp = dgram.createSocket('udp4');
		const free = await new Promise(resolve => udp.once('error', () => resolve(false)).bind(port, '127.0.0.1', () => resolve(true)));
		if (free) await new Promise(resolve => udp.close(resolve));
		await new Promise(resolve => tcp.close(resolve));
		if (free) return port;
	}
	throw new Error('no free port on this computer');
}

/** Starts the relay. `extra` holds more configuration lines, for example shorter times. */
export async function startCoturn({ extra = [], program = process.env.TURNSERVER || 'turnserver' } = {}) {
	const secret = randomBytes(32).toString('base64');
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wabi-coturn-'));
	const port = await freePort();
	const file = path.join(directory, 'turnserver.conf');
	fs.writeFileSync(file, renderConfig(fs.readFileSync(TEMPLATE, 'utf8'), { secret, port, directory, extra }), { mode: 0o600 });
	const child = spawn(program, ['-c', file], { stdio: 'ignore' });
	let ended = null;
	// Ctrl+C must not leave a relay behind.
	const interrupted = () => { child.kill('SIGKILL'); fs.rmSync(directory, { recursive: true, force: true }); process.exit(1); };
	for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, interrupted);
	child.once('error', error => { ended = error.message; });
	child.once('exit', code => { ended ??= `it stopped with code ${code}`; });
	// The relay's own log, without the secret, for a failure message.
	const lines = () => fs.readdirSync(directory).filter(name => name.includes('log'))
		.flatMap(name => fs.readFileSync(path.join(directory, name), 'utf8').replaceAll(secret, '<secret>').split('\n'));
	const log = () => lines().slice(-25).join('\n');
	// Relay connections that were kept open by a renewal (closing one is logged with lifetime=0).
	const renewals = () => lines().filter(line => /: refreshed,.*lifetime=[1-9]/.test(line)).length;
	const stop = async () => {
		for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, interrupted);
		if (ended === null) {
			const gone = new Promise(resolve => child.once('exit', resolve));
			child.kill('SIGTERM');
			const hard = setTimeout(() => child.kill('SIGKILL'), 5000);
			await gone;
			clearTimeout(hard);
		}
		fs.rmSync(directory, { recursive: true, force: true });
	};
	const deadline = Date.now() + 60_000;
	for (;;) {
		if (ended !== null) { const text = log(); await stop(); throw new Error(`coturn did not start: ${ended}\n${text}`); }
		const up = await new Promise(resolve => {
			const probe = net.connect(port, '127.0.0.1', () => { probe.destroy(); resolve(true); });
			probe.once('error', () => resolve(false));
		});
		if (up) break;
		if (Date.now() > deadline) { await stop(); throw new Error('coturn did not open its port within a minute'); }
		await new Promise(resolve => setTimeout(resolve, 200));
	}
	return { port, host: '127.0.0.1', secret, log, renewals, stop };
}
