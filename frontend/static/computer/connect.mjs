// Gets the program for "My computer" from the Wabi server in the address, and starts it.
// Wabi shows the line that runs this: Settings > My AI > My computer.
import { spawnSync } from 'node:child_process';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const FILES = ['wabi-t3.mjs', 'dispatch.mjs', 'chats.mjs', 'words.mjs'];
try {
	const address = process.argv.find((word) => /^https?:\/\/[^/\s]+\/mcp\/[A-Za-z0-9_-]+$/.test(word));
	if (!address) throw new Error('The address is missing. Copy the whole line from Wabi.');
	if (Number(process.versions.node.split('.')[0]) < 20) throw new Error(`This needs Node 20 or newer, and this is ${process.versions.node}. Get it at https://nodejs.org`);
	const folder = join(process.env.LOCALAPPDATA || process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'wabi-computer');
	const texts = await Promise.all(FILES.map(async (name) => {
		const response = await fetch(new URL(`/computer/${name}`, address), { redirect: 'error', signal: AbortSignal.timeout(30_000) });
		const text = await response.text();
		// A server without this file may answer with its start page.
		if (!response.ok || /^\s*</.test(text)) throw new Error(`${new URL(address).host} did not give ${name} (answer ${response.status}).`);
		return text;
	}));
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	FILES.forEach((name, n) => { writeFileSync(join(folder, `${name}.new`), texts[n], { mode: 0o600 }); });
	FILES.forEach((name) => renameSync(join(folder, `${name}.new`), join(folder, name)));
	process.exitCode = spawnSync(process.execPath, [join(folder, 'wabi-t3.mjs'), 'setup', address], { stdio: 'inherit' }).status ?? 1;
} catch (error) {
	console.error(`Not connected: ${error.message}`);
	process.exitCode = 1;
}
