/**
 * Carries out a settings command (settingsCommands.ts) with the same stores and the same saves as
 * the Settings pages. What it has to say is a note on this screen, never a message in the room,
 * and a change can be undone from that note.
 */
import { get } from 'svelte/store';
import { getStoredAccessibilitySettings, updateAccessibilitySettings } from '$lib/accessibility';
import { _ } from '$lib/i18n';
import { saveThemeSoon } from '$lib/theme/themeRecord';
import { currentTheme, sceneryChoice, setScenery, themeStore } from '$lib/theme/themeStore';
import { getThemeById } from '$lib/theme/themes';
import { toast } from '$lib/toast';
import { getStoredUiSize, setUiSize, uiSizePlan } from '$lib/uiSize';
import { quickSetting } from './quickSettings';
import type { QuickAnswer } from './quickSettingAccess';
import { CHAT_TEXT_PX, MAX_FONT_PX, MIN_FONT_PX, type SettingsCommand } from './settingsCommands';

const words = (key: string, values: Record<string, string | number> = {}) => get(_)(key, { values });
const save = () => saveThemeSoon(() => toast(words('settings_cmd.not_saved'), { tone: 'error' }));

function done(message: string, undo: () => void): void {
	toast(message, { action: words('settings_cmd.undo'), onAction: undo });
}

/** Says what is wrong with a line that cannot be carried out; false when nothing is. */
export function explainSettingsCommand(command: SettingsCommand): boolean {
	if (command.kind !== 'problem') return false;
	if (command.problem === 'quick') {
		const { choices, volume } = quickSetting(command.verb);
		const names = [...choices().map((choice) => choice.name), ...(volume ? ['0–100'] : [])].join(', ');
		toast(words('settings_cmd.unknown_choice', { name: command.typed, command: `/${command.verb}`, choices: names }), { tone: 'warning' });
		return true;
	}
	const values = { name: command.typed, min: MIN_FONT_PX, max: MAX_FONT_PX };
	const key = {
		page: 'settings_cmd.unknown_page',
		look: 'settings_cmd.unknown_look',
		background: 'settings_cmd.unknown_background',
		pixels: 'settings_cmd.pixels_range',
		size: 'settings_cmd.size_range'
	}[command.problem];
	toast(words(key, values), { tone: 'warning' });
	return true;
}

export async function runSettingsCommand(command: SettingsCommand): Promise<void> {
	if (explainSettingsCommand(command)) return;

	if (command.kind === 'open') {
		// The main layout takes the event. A chat in a window of its own has no Settings to open.
		const asked = new CustomEvent('wabi:open-settings', { detail: { tab: command.tab ?? undefined }, cancelable: true });
		window.dispatchEvent(asked);
		if (!asked.defaultPrevented) toast(words('settings_cmd.other_window'), { tone: 'warning' });
		return;
	}

	if (command.kind === 'theme') {
		const { themeId, customTheme } = get(themeStore);
		if (themeId !== 'custom' && getThemeById(themeId).id === command.id) {
			toast(words('settings_cmd.already_on', { name: command.name }));
			return;
		}
		themeStore.setThemeId(command.id);
		save();
		done(words('settings_cmd.on', { name: command.name }), () => {
			if (themeId === 'custom' && customTheme) themeStore.setCustomTheme(customTheme);
			else themeStore.setThemeId(themeId);
			save();
		});
		return;
	}

	if (command.kind === 'background') {
		// A theme with a picture of its own can move without a background drifting over it.
		const pictureMoves = command.id === 'none' && get(sceneryChoice).hasScenery && get(sceneryChoice).scenery === 'moving';
		if ((get(currentTheme).ambient?.effect ?? 'none') === command.id && !pictureMoves) {
			toast(command.id === 'none' ? words('settings_cmd.background_off') : words('settings_cmd.already_on', { name: command.name }));
			return;
		}
		// The backgrounds download when one is first wanted; each starts from its own colors and pace.
		const [{ chooseAmbient }] = await Promise.all([import('$lib/effects/ambientChoice'), import('$lib/effects/built-in')]);
		const before = get(themeStore).themeAmbient;
		if (command.id === 'none') setScenery('still');
		else chooseAmbient(command.id);
		save();
		done(command.id === 'none' ? words('settings_cmd.background_off') : words('settings_cmd.background_on', { name: command.name }), () => {
			themeStore.setThemeAmbient(before);
			save();
		});
		return;
	}

	if (command.kind === 'interface') {
		const before = getStoredUiSize();
		const size = Math.round(setUiSize(command.size) * 100);
		const { heldBack, zoom } = get(uiSizePlan);
		done(heldBack ? words('settings_cmd.interface_held_back', { size, fits: Math.floor(zoom * 100) }) : words('settings_cmd.interface_set', { size }), () => setUiSize(before));
		return;
	}

	if (command.kind === 'quick') {
		const { verb, value, choice } = command;
		const setting = quickSetting(verb);
		const access = (await import('./quickSettingAccess')).quickAccess(verb, choice === null);
		const blocked = access.blocked?.();
		if (blocked) {
			toast(blocked, { tone: 'warning' });
			return;
		}
		// Asked when it is said, because the language itself may have changed by then.
		const now = () => ({
			setting: words(choice ? setting.label : setting.volume?.label ?? setting.label),
			choice: choice ? choice.text ?? words(choice.label ?? '') : `${value}%`
		});
		const before = access.read();
		if (before === value) {
			toast(words('settings_cmd.already_set', now()));
			return;
		}
		/** Null when nothing changed; the reason has then been said. */
		const change = async (to: string): Promise<QuickAnswer | null> => {
			const answer = ((await access.write(to)) ?? {}) as QuickAnswer;
			if (answer.refused) toast(answer.refused, { tone: 'warning' });
			return answer.refused === undefined ? answer : null;
		};
		const answer = await change(value);
		if (answer) done(answer.note ?? words('settings_cmd.set', now()), () => void change(before));
		return;
	}

	if (command.kind === 'size') {
		const before = getStoredAccessibilitySettings().interfaceScale;
		const { interfaceScale } = updateAccessibilitySettings({ interfaceScale: command.scale });
		const said = command.words === 'pixels'
			? words('settings_cmd.pixels_set', { size: Math.round(interfaceScale * CHAT_TEXT_PX * 10) / 10 })
			: words('settings_cmd.size_set', { size: Math.round(interfaceScale * 100) });
		done(said, () => updateAccessibilitySettings({ interfaceScale: before }));
	}
}
