import { STEPS } from './ownerSetupWalkthrough';

/**
 * Every rule of the server (the ids of `GET /api/admin/server-rules`) and the one component that
 * changes it. `serverRulesControls.test.ts` holds this against the source: each control is shown in
 * exactly one place a person can reach, never on the Rules overview, and nothing else saves the same
 * setting except what is listed here with a reason. A new rule fails that test until it has a line.
 *
 * Paths are relative to `src/lib/components`.
 */
export type RuleControl = {
	control: string;
	/** Its key at `/api/admin/policies/<key>`, when it is saved there. */
	policyKey?: string;
	/** The store that sends the save, when the component does not do it itself. Relative to `src/lib`. */
	savedBy?: string;
	/**
	 * For a rule with no key there: what in the source sends the save, a route or a function (with its
	 * bracket); a route is saved to with PUT unless `method` says otherwise. `in`: the file that sends it, when that is not the control. `helper`: where it is defined.
	 */
	sends?: Array<{ text: string; method?: 'POST'; in?: string; helper?: string }>;
};

const SWITCHES = 'policySwitches.ts';
const JOINING = { control: 'settings/AdminSettingsTab.svelte', policyKey: 'auth_policy' };
const PRIVACY = { control: 'admin/PrivacyCenter.svelte', sends: [{ text: '/api/server-center/privacy' }] };
const AI_LIMITS = { control: 'admin/AiTalkRow.svelte', policyKey: 'ai_conversation_limits' };
const AI_SURFACES = { control: 'admin/BotSurfaceLimitsRow.svelte', policyKey: 'bot_surface_limits' };
const UPLOAD_LINKS = { control: 'admin/UploadLinksRow.svelte', policyKey: 'upload_links' };
const ADDONS: RuleControl = { control: 'settings/AddonSettingsTab.svelte', sends: [{ text: 'switchAddon(', helper: 'components/settings/addonDetection.ts' }, { text: '/switch`', method: 'POST', in: 'components/settings/addonDetection.ts' }] };
const LORE = { control: 'lore/LoreRolesAdmin.svelte', sends: [{ text: 'setLoreDefaultPolicy(', helper: 'api/lore.ts' }, { text: 'setLoreGuestFileChanges(', helper: 'api/lore.ts' }] };

export const RULE_CONTROLS: Record<string, RuleControl> = {
	join_mode: JOINING,
	guest_access: JOINING,
	guest_access_opening: { control: 'settings/GuestAccessOpeningRow.svelte', policyKey: 'guest_access_opening', savedBy: SWITCHES },
	raid_mode: { control: 'admin/RaidModePanel.svelte', sends: [{ text: '/api/server-center/raid-mode' }] },
	rules_acknowledgement: { control: 'admin/CommunityRulesPanel.svelte', sends: [{ text: '/api/server-center/rules', in: 'houseRules/saveRules.ts' }] },
	desk_before_sign_in: { control: 'admin/DeskVisibilityRow.svelte', policyKey: 'reference_desk_visibility', savedBy: SWITCHES },
	look_alike_names: { control: 'admin/AccountNamesPanel.svelte', policyKey: 'account_names' },
	guest_profile_images: { control: 'settings/GuestProfileImages.svelte', policyKey: 'guest_profile_images' },
	guest_default_media: { control: 'settings/GuestProfileImages.svelte', policyKey: 'guest_default_media' },
	staff_peer_actions: { control: 'admin/StaffPeerActionsRow.svelte', policyKey: 'staff_peer_actions' },
	report_handling: { control: 'admin/ReportHandlingRow.svelte', policyKey: 'report_handling', savedBy: SWITCHES },
	channel_deletion: { control: 'admin/ChannelDeletionRow.svelte', policyKey: 'channel_deletion' },
	call_helper_machines: { control: 'admin/CallHelperPolicyRow.svelte', policyKey: 'call_helper_machines' },
	ai_space_marking: { control: 'admin/AiSpacesServerRow.svelte', policyKey: 'ai_space_marking' },
	// Who calls that file is held by aiSpaceChoiceSource.test.ts.
	ai_spaces_default: { control: 'admin/AiSpacesServerRow.svelte', sends: [{ text: '/ai-spaces-default', in: 'aiSpaceChoice.ts' }] },
	word_filters: { control: 'admin/SafetyRulesPanel.svelte', sends: [{ text: '/api/server-center/safety' }] },
	word_filters_for_admins: { control: 'admin/SafetyAdminsModeRow.svelte', policyKey: 'safety_rules_for_admins' },
	plain_upload_links: UPLOAD_LINKS,
	upload_link_lifetime: UPLOAD_LINKS,
	erase_deleted_message_files: { control: 'admin/EraseDeletedFilesRow.svelte', policyKey: 'erase_deleted_message_files', savedBy: SWITCHES },
	upload_share: { control: 'admin/DiskShareRow.svelte', policyKey: 'upload_share' },
	private_chat_word_filters: PRIVACY,
	report_snapshot_days: PRIVACY,
	default_retention: PRIVACY,
	analytics: PRIVACY,
	external_processing: PRIVACY,
	bots_paused: { control: 'admin/BotsPausedRow.svelte', policyKey: 'bots_paused', savedBy: 'botsPaused.ts' },
	bot_wake: { control: 'admin/AiTalkRow.svelte', policyKey: 'bot_wake' },
	member_ais_call_server_ais: { control: 'admin/AiTalkRow.svelte', policyKey: 'bot_wake' },
	member_ai_placement: { control: 'admin/MemberAiPlacementRow.svelte', policyKey: 'member_ai_placement', savedBy: SWITCHES },
	ai_chain_depth: AI_LIMITS,
	ai_floor_posts: AI_LIMITS,
	ai_room_posts: AI_LIMITS,
	ai_server_posts: AI_LIMITS,
	ai_forum_wait: AI_SURFACES,
	ai_room_writes: AI_SURFACES,
	bot_blob_downloads: { control: 'admin/BotBlobDownloadsRow.svelte', policyKey: 'bot_blob_downloads', savedBy: SWITCHES },
	bot_activity_log: { control: 'admin/BotActivityLogRow.svelte', policyKey: 'bot_activity_log' },
	payments: { control: 'admin/PaymentAccessPanel.svelte', sends: [{ text: 'saveAdminPaymentAccessPolicy(', in: 'components/AdminWorkspace.svelte', helper: 'api/admin.ts' }, { text: '/api/payments/access', method: 'POST', in: 'api/paymentCheckout.ts' }] },
	office_tools: { control: 'settings/AdminSettingsTab.svelte', sends: [{ text: "'/capabilities'" }] },
	volunteer_boosting: { control: 'admin/VolunteerBoostersPanel.svelte', sends: [{ text: '/api/boosters/policy' }] },
	addon_steam: ADDONS,
	addon_game_search: ADDONS,
	addon_project_workers: ADDONS,
	addon_game_sync: ADDONS,
	addon_tailcat: ADDONS,
	addon_lore: ADDONS,
	lore_default_access: LORE,
	lore_guest_file_changes: LORE
};

/** The only other places that save one of these settings. */
export const SECOND_WRITERS: Array<{ file: string; policyKeys: string[]; reason: string }> = [
	{ file: 'firstSteps/build.ts', policyKeys: ['auth_policy'], reason: 'the set-up of a new server, once' },
	{ file: 'components/admin/OwnerSetupWalkthrough.svelte', policyKeys: Object.values(STEPS).flatMap((step) => step.policyKey ?? []), reason: 'the first-time set-up, for the owner only' }
];

/** The only controls shown in a second place, each with what must be in its tag there. */
export const SECOND_MOUNTS: Array<{ control: string; in: string; with: string; reason: string }> = [
	{ control: 'admin/CommunityRulesPanel.svelte', in: 'admin/OwnerSetupWalkthrough.svelte', with: 'startOpen', reason: 'the first-time set-up, for the owner only' },
	{ control: 'admin/CommunityRolesPanel.svelte', in: 'admin/OwnerSetupWalkthrough.svelte', with: 'showStaffPeerRow={false}', reason: 'the first-time set-up, for the owner only; its Admins part has that rule' }
];
