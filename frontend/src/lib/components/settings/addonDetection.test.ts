import { describe, expect, test } from 'bun:test';
import { capabilityToPluginRecord, type AddonCapabilityRecord } from '$lib/addonCapability';
import { pluginBackendAddons, pluginFrontendAddons } from './addonDetection';

/** As GET /api/addons sends them. */
const sent = (id: string, more: Partial<AddonCapabilityRecord>): AddonCapabilityRecord =>
	({ id, name: id, version: '0.1.0', enabled: false, compiled: true, backendRuntime: 'rust', frontend: { bundled: false }, ...more });
const plugins = [
	sent('steam', { runtimeEnv: 'WABI_STEAM_ENABLED', runtimeSwitch: true, frontend: { bundled: true } }),
	sent('game-sync', { enabled: true, runtimeSwitch: true, frontend: { bundled: true } }),
	sent('payments-eu', { enabled: true, runtimeSwitch: false }),
	sent('webhooks', { runtimeSwitch: false })
].map(capabilityToPluginRecord);

describe('what this server includes', () => {
	test('an add-on that is off keeps its switch', () => {
		const steam = pluginBackendAddons(plugins).find((addon) => addon.id === 'steam');
		expect(steam).toMatchObject({ enabled: false, runtimeSwitch: true, runtimeEnv: 'WABI_STEAM_ENABLED' });
		expect(pluginBackendAddons(plugins).find((addon) => addon.id === 'payments-eu')).toMatchObject({ enabled: true, runtimeSwitch: false });
	});

	test('each has one row, and what nobody can switch on has none', () => {
		const rows = [...pluginBackendAddons(plugins), ...pluginFrontendAddons(plugins)].map((addon) => addon.id);
		expect(rows).toEqual(['game-sync', 'payments-eu', 'steam']);
	});
});
