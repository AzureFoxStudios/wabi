<!-- Staff actions for one person in a voice room, with the room where a mute or deafen was put. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Menu from '$lib/components/ui/Menu.svelte';
	import { loadVoiceRestrictions, sendVoiceStaffAction, voiceStaffItems, type VoiceStaffAnswer } from '$lib/voiceStaffActions';

	let { channelId, userId, name, canMute }: { channelId: string; userId: string; name: string; canMute: boolean } = $props();

	const accountId = $derived(Number(userId.replace(/^user-/, '')));
	let answer = $state<VoiceStaffAnswer | 'failed' | null>(null);
	let request = 0;

	// Asked each time the menu opens: somebody else may have changed it since.
	async function load(open: boolean): Promise<void> {
		if (!open) return;
		const mine = ++request;
		answer = null;
		try {
			const loaded = await loadVoiceRestrictions(channelId, accountId);
			if (mine === request) answer = loaded;
		} catch (error) {
			console.warn('[voice] where a mute was put could not be read', error);
			if (mine === request) answer = 'failed';
		}
	}

	const items = $derived(voiceStaffItems({
		t: $_,
		here: channelId,
		answer,
		canMute,
		act: (action, room) => sendVoiceStaffAction(action, room, accountId)
	}));
</script>

<Menu
	class="w-ibtn w-ibtn--sm voice-member-staff"
	label={$_('voice_rules.staff_menu', { values: { name } })}
	triggerLabel={$_('voice_rules.staff_menu', { values: { name } })}
	heading={name}
	align="end"
	{items}
	onopenchange={(open) => void load(open)}
><Icon name="more" size={14} /></Menu>
