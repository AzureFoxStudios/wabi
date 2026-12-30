import { expect, test } from 'bun:test';
import { HOST_KNOWN, hostProblem } from './hostProblem';

test('every answer it knows is one that is really given', async () => {
	const files = await Promise.all([
		'src-tauri/src/hosting/mod.rs', 'src-tauri/src/hosting/profile.rs', 'src-tauri/src/hosting/lan.rs',
		'core/crates/wabi-server/src/api/invites.rs', 'frontend/src/lib/hostInvites.ts'
	].map((path) => Bun.file(new URL(`../../../../${path}`, import.meta.url)).text()));
	const said = files.join('\n');
	for (const [part] of HOST_KNOWN) expect(said.includes(part), part).toBe(true);
});

test('a place that does not start says so in plain words and keeps the reason', () => {
	const reason = 'Authority stopped during startup. The port may be occupied, data locked, or recovery may have failed; inspect hosting/logs.';
	expect(hostProblem(reason)).toEqual({ text: 'host_page.problem_start', detail: reason });
});

test('its own address is explained to the owner, not to a friend', () => {
	expect(hostProblem(new Error('This address cannot identify your computer to a guest. Use a LAN address or a reachable HTTPS address.'))).toEqual({ text: 'host_page.problem_own_address' });
});

test('what a new account is refused for has the same words as on an invitation', () => {
	expect(hostProblem('Handle already taken (400 Bad Request)')).toEqual({ text: 'join_page.problem_handle_taken' });
});
