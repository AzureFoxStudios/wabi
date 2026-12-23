// Keeps the made-up people beside their data, so another part of the rehearsal can go on with them.
import { readFile, writeFile } from 'node:fs/promises';
import { AiApp } from './ai-app.mjs';
import { Person } from './client.mjs';

const keys = async pair => ({ private: await crypto.subtle.exportKey('jwk', pair.privateKey), public: await crypto.subtle.exportKey('jwk', pair.publicKey) });
const pair = async (stored, name, uses) => ({
	privateKey: await crypto.subtle.importKey('jwk', stored.private, { name, namedCurve: 'P-256' }, true, uses[0]),
	publicKey: await crypto.subtle.importKey('jwk', stored.public, { name, namedCurve: 'P-256' }, true, uses[1])
});

export async function save(world, home) {
	const people = {};
	for (const [key, person] of Object.entries(world.people)) {
		const { server, socket, init, stepup, device, ...rest } = person;
		people[key] = { ...rest, device: device && { deviceId: device.deviceId, dh: await keys(device.dh), signing: await keys(device.signing) } };
	}
	const apps = Object.fromEntries(Object.entries(world.apps).map(([key, app]) => [key, { ...app }]));
	await writeFile(`${home}/world.json`, JSON.stringify({ ...world, people, apps }), { mode: 0o600 });
}

export async function load(home) {
	const world = JSON.parse(await readFile(`${home}/world.json`));
	for (const [key, stored] of Object.entries(world.people)) {
		const person = Object.assign(new Person(stored.name), stored);
		if (stored.device) person.device = { deviceId: stored.device.deviceId, keys: {}, dh: await pair(stored.device.dh, 'ECDH', [['deriveBits'], []]), signing: await pair(stored.device.signing, 'ECDSA', [['sign'], ['verify']]) };
		world.people[key] = person;
	}
	for (const [key, stored] of Object.entries(world.apps)) world.apps[key] = Object.assign(new AiApp(stored.url), stored);
	return world;
}
