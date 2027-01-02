/** Who calls, and who is called, stands there with their picture. Without one it is their letter. */
import { expect, test } from 'bun:test';
import { registerSvelteServerPlugin } from '../../../test/svelteServerPlugin';

registerSvelteServerPlugin();
(await import('$lib/i18n')).initI18n();
const { render } = await import('svelte/server');
const { default: Incoming } = await import('./IncomingCallModal.svelte');
const { default: Outgoing } = await import('./OutgoingCallModal.svelte');

const nothing = () => {};
const caller = { username: 'nora', isVideoCall: false, scope: 'direct' };
const face = (Window: unknown, picture?: string) =>
	/<div class="caller-avatar">(.*?)<\/div>/s.exec(render(Window as never, { props: {
		caller, picture, scope: 'direct', groupCallRingingTargets: [], onAnswer: nothing, onReject: nothing, onCancel: nothing, onOpenRingingMenu: nothing
	} } as never).body)![1].replace(/<!--.*?-->/g, '');

for (const [name, Window] of [['somebody calls', Incoming], ['calling somebody', Outgoing]] as const) {
	test(name, () => {
		expect(face(Window, 'https://pictures.example/nora.webp')).toMatch(/^<img src="https:\/\/pictures\.example\/nora\.webp" alt=""\/?>$/);
		expect(face(Window)).toBe('N');
	});
}
