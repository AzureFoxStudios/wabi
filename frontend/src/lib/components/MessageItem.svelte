<script lang="ts">
	import { onMount, type ComponentProps } from 'svelte';
	import type { Message } from '$lib/socket';
	import {
		getTranslatorSettings,
		TRANSLATOR_SETTINGS_CHANGED_EVENT,
		translationOf,
		type MessageTranslation,
		type TranslatorSettings
	} from './message/messageTranslator';
	import { observeTranslatorVisibility } from '$lib/addons/translatorViewport';
	import MessageItemContent from './MessageItemContent.svelte';
	import { steadyProps } from './message/steadyProps.svelte';
	import { autoTranslationSkip } from '$lib/addons/translatorAutoPolicy';
	import { keepReasonFor } from '$lib/privacy/contentEgress';
	import { e2eeStatusRevision, roomContentKeepReason } from '$lib/dm/dmE2eeState';

	type Props = Omit<ComponentProps<typeof MessageItemContent>, 'message'> & {
		message: Message;
		ownMessage?: boolean;
		[key: string]: unknown;
	};

	let {
		message: given,
		messageDomId = '',
		translatedText = undefined,
		translationLoading = false,
		translationSourceLang = undefined,
		ownMessage = false,
		editText = '',
		...rest
	}: Props = $props();
	const message = $derived(given);
	const row = steadyProps(rest as Props, [
		'author', 'replyToMsg', 'filteredMessage', 'quickReactionEmojis', 'messageAnimation', 'refusedEdit', 'currentUser',
		'displayEnhancementSettingsStore', 'roleDefinitions', 'channels', 'emojis'
	]);

	let translatorSettings = $state<TranslatorSettings>(getTranslatorSettings());
	let isNearViewport = $state(false);
	let autoTranslation = $state<MessageTranslation | undefined>(undefined);
	let lastAutoRequestKey = $state('');
	let requestGeneration = 0;

	// Kept content (privacy/contentEgress.ts) is never auto-translated. Derived here from the
	// message and the room, so a parent cannot switch it off.
	let channelId = $derived(String(rest.currentChannel ?? ''));
	let channelType = $derived(
		((row.channels as Array<{ id: string; type?: string }> | undefined) ?? []).find((channel) => channel.id === channelId)?.type ?? null
	);
	let roomKeep = $derived(roomContentKeepReason(channelId, channelType, $e2eeStatusRevision));
	let contentOnDevice = $derived(keepReasonFor(message, roomKeep) !== null);

	// A manual translation wins over an automatic one. Only the manual request shows a loading
	// hint: automatic mode checks every message scrolled into view, so its work stays silent.
	let shownAutoTranslation = $derived(translationOf(autoTranslation, message.text || ''));
	let effectiveTranslatedText = $derived(translatedText ?? shownAutoTranslation?.text);
	let effectiveSourceLang = $derived(translatedText !== undefined ? translationSourceLang : shownAutoTranslation?.language);

	onMount(() => {
		const element = document.getElementById(messageDomId || `message-${message.id}`);
		const stopObserving = element
			? observeTranslatorVisibility(element, (visible) => {
				isNearViewport = visible;
			})
			: () => {};

		const handleSettingsChanged = (event: Event) => {
			const detail = (event as CustomEvent<TranslatorSettings>).detail;
			translatorSettings = detail || getTranslatorSettings();
			if (translatorSettings.mode !== 'auto') {
				requestGeneration += 1;
				autoTranslation = undefined;
				lastAutoRequestKey = '';
			}
		};
		window.addEventListener(TRANSLATOR_SETTINGS_CHANGED_EVENT, handleSettingsChanged);

		return () => {
			stopObserving();
			window.removeEventListener(TRANSLATOR_SETTINGS_CHANGED_EVENT, handleSettingsChanged);
			requestGeneration += 1;
		};
	});

	$effect(() => {
		const text = message.text || '';
		const settings = translatorSettings;
		const skip = autoTranslationSkip({
			visible: isNearViewport,
			manualTranslation: translatedText,
			ownMessage,
			mode: settings.mode,
			messageType: String(message.type || ''),
			localCard: Boolean(message.localCard || message.userId === 'local-directions'),
			keepOnDevice: contentOnDevice
		});
		if (skip === 'kept') {
			// Kept content: drop any translation in flight and forget the last request, so it is
			// asked again if the room later turns out to be server-readable.
			requestGeneration += 1;
			autoTranslation = undefined;
			lastAutoRequestKey = '';
			return;
		}
		if (skip) return;
		void runAutoTranslation(text, settings);
	});

	async function runAutoTranslation(text: string, settings: TranslatorSettings): Promise<void> {
		const requestKey = [
			message.id,
			text,
			settings.providerUrl,
			settings.targetLang,
			settings.understoodLanguages.join(',')
		].join('\n');
		if (requestKey === lastAutoRequestKey) return;
		lastAutoRequestKey = requestKey;
		autoTranslation = undefined;

		const generation = ++requestGeneration;
		try {
			const { requestAutoTranslation } = await import('$lib/addons/translatorAuto');
			const result = await requestAutoTranslation(message.id, text, settings, { message, channelId, channelType });
			if (generation !== requestGeneration) return;
			autoTranslation = result?.translatedText ? { of: text, text: result.translatedText, language: result.detectedLanguage } : undefined;
		} catch {
			// Auto translation is assistive UI. Provider failures stay quiet here;
			// Settings > Add-ons exposes an explicit health check for diagnosis.
			if (generation === requestGeneration) {
				autoTranslation = undefined;
			}
		}
	}
</script>

<MessageItemContent
	{...rest}
	{...row}
	{message}
	{messageDomId}
	{ownMessage}
	translatedText={effectiveTranslatedText}
	{translationLoading}
	translationSourceLang={effectiveSourceLang}
	{editText}
/>
