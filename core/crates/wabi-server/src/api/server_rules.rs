//! GET /api/admin/server-rules: every rule of the server on one page (Admin ›
//! Rules overview), for the owner and admins. It changes nothing.
//!
//! Every value comes from the function that enforces the rule, called now. A
//! setting that cannot be read is said to be so, with what the server does in
//! that case, and the answer is still 200. The answer holds short code words,
//! numbers and times only: never a name, an account, a chat, an address, a key
//! or a filter's words. The app has the sentences (`rules_overview` in its
//! language files).
//!
//! To add a rule: one `rows.push(...)` in `read_rules`, then the steps in
//! `docs/plans/2026-12-22-rules-overview.md`. A setting that is no rule goes
//! into `ELSEWHERE` with a reason.

use axum::{
    extract::State,
    http::HeaderMap,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Map, Value};
use std::{path::Path, sync::Arc};

use super::{addons, auth, boosters, payments, server_center, user, workspace};
use crate::{addon_switches::env_override, state::{AppState, SafetyAdminMode}, upload_links, upload_share};

const POLICIES: &str = "admin_policies.json";
const CENTER: &str = "server_center.json";
const AI_SPACES: &str = "ai_spaces.json";

const ON_OFF: &[&str] = &["on", "off"];
const WHO: &[&str] = &["owner_admins", "owner_only"];

/// Everything `blockedBy` can say beside a value.
const BLOCKED_BY: &[&str] = &[
    // "On", but nobody gets in this way now, and why.
    "raid_mode",
    "desktop_host",
    "join_mode",
    "server_center_unreadable",
    // Add-ons.
    "set_on_server_machine",
    "not_in_this_build",
    "applies_after_restart",
    // The switch is on, but the filters themselves are off.
    "word_filters_off",
    // Members are told this; nothing in the server acts on it.
    "statement_only",
];

/// (id, reason, home, the settings it stands for): what is set somewhere else
/// or is saved without being a rule. Reasons: `not_enforced` (saved, and
/// nothing in the server acts on it), `content` (text, pictures or an
/// address), `per_item` (set per room, person, bot, machine or invitation),
/// `server_machine` (set where the server runs).
const ELSEWHERE: &[(&str, &str, &str, &[&str])] = &[
    ("server_identity", "content", "admin:branding", &["admin_policies.json#frontend_app_metadata"]),
    ("translator", "content", "settings:admin", &["admin_policies.json#translator_assist"]),
    ("room_gates", "per_item", "admin:moderation", &["server_center.json#channelMinRoles", "server_center.json#channelCommunityRoles", "server_center.json#channelExtraRoles"]),
    ("community_roles", "per_item", "admin:roles", &["server_center.json#communityRoles", "server_center.json#reactionRoles", "server_center.json#waitForRole"]),
    ("room_retention", "per_item", "none", &["channel_retention.json"]),
    ("voice_rooms", "per_item", "none", &["voice_policies.json", "voice_listen_only_speakers.json"]),
    ("room_ai_marks", "per_item", "admin:ai", &["ai_spaces.json#rooms"]),
    ("bot_rooms", "per_item", "admin:ai", &["bot_post_policy.json", "server_center.json#announcementAis"]),
    ("bot_sponsors", "per_item", "none", &["bot_ai_sponsors.json"]),
    ("member_ais", "per_item", "none", &["bot_requests.json"]),
    // Members sign their AI apps in to one of these; there is no server-wide
    // setting for that.
    ("ai_connections", "per_item", "admin:ai", &["ai_connections.json"]),
    ("invitations", "per_item", "settings:admin", &["join-invites-v1.json", "join-invites-notes.json"]),
    ("forum_labels", "per_item", "none", &["forum_extras.json"]),
    ("lore_roles", "per_item", "lore", &["lore_roles.json#roles"]),
    ("lore_git_backups", "per_item", "lore", &["lore_backups.json"]),
    ("service_roles", "per_item", "admin:roles", &[]),
    ("private_access_devices", "per_item", "admin:infrastructure", &[]),
    ("payment_blocks", "per_item", "admin:payments", &[]),
    ("community_entry_points", "per_item", "admin:infrastructure", &["community_roster.json"]),
    ("personal_choices", "per_item", "none", &["conversation_bot_workspace.json", "conversation_notes.json", "e2ee_state.json", "file_offer_policy.json", "web_push.json"]),
    ("server_machine", "server_machine", "none", &["service_endpoints.json", "media_nodes.json"]),
    ("size_limits", "not_enforced", "none", &["admin_policies.json#upload_limits", "admin_policies.json#download_limits"]),
    ("community_nodes", "not_enforced", "none", &["admin_policies.json#community_node_access", "admin_policies.json#community_node_announcements"]),
    ("runtime_tuning", "not_enforced", "admin:runtime", &["admin_policies.json#runtime_tuning"]),
    ("filter_flag_room", "not_enforced", "none", &["server_center.json#safety.defaultFlagChannelId"]),
    ("donations", "not_enforced", "none", &[]),
];

/// Whether this key of `admin_policies.json` is saved without any effect.
pub(super) fn is_only_saved(key: &str) -> bool {
    let setting = format!("{POLICIES}#{key}");
    ELSEWHERE.iter().any(|(_, reason, _, settings)| *reason == "not_enforced" && settings.contains(&setting.as_str()))
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Shown {
    Word(&'static str),
    Number(u32),
    /// The server says nothing that could be shown.
    Unknown,
}

impl From<Shown> for Value {
    fn from(shown: Shown) -> Self {
        match shown {
            Shown::Word(word) => json!(word),
            Shown::Number(number) => json!(number),
            Shown::Unknown => Value::Null,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Reading {
    Ok,
    /// The file reads, this one setting in it does not.
    Malformed,
    /// The file the setting is in cannot be read.
    Unreadable,
}

struct Rule {
    id: &'static str,
    group: &'static str,
    /// Where it is saved, as `file#field`; for the check that none is missing.
    #[cfg_attr(not(test), allow(dead_code))]
    setting: &'static str,
    home: &'static str,
    reading: Reading,
    value: Shown,
    default: Shown,
    values: &'static [&'static str],
    range: Option<(u32, u32)>,
    owner_only: bool,
    /// Fixed outside the app, so changing it there does nothing.
    fixed: bool,
    count: Option<usize>,
    until: Option<String>,
    blocked_by: Vec<&'static str>,
}

impl Rule {
    /// A rule that is one of a few words. It may be changed by the owner and
    /// admins unless `owner_only` follows.
    fn new(group: &'static str, id: &'static str, setting: &'static str, home: &'static str) -> Self {
        Self {
            id, group, setting, home,
            reading: Reading::Ok, value: Shown::Unknown, default: Shown::Unknown, values: &[], range: None,
            owner_only: false, fixed: false, count: None, until: None, blocked_by: vec![],
        }
    }

    fn words(mut self, values: &'static [&'static str], default: &'static str, value: &'static str) -> Self {
        (self.values, self.default, self.value) = (values, Shown::Word(default), Shown::Word(value));
        self
    }

    fn on_off(self, default: bool, on: bool) -> Self {
        self.words(ON_OFF, word(default), word(on))
    }

    /// "The owner and admins" or "the owner alone".
    fn admins_too(self, default: bool, admins_may: bool) -> Self {
        let who = |admins| if admins { "owner_admins" } else { "owner_only" };
        self.words(WHO, who(default), who(admins_may))
    }

    fn number(mut self, default: u32, value: u32, most: u32) -> Self {
        (self.range, self.default, self.value) = (Some((1, most)), Shown::Number(default), Shown::Number(value));
        self
    }

    fn read_as(mut self, reading: Reading) -> Self {
        self.reading = reading;
        self
    }

    fn owner_only(mut self) -> Self {
        self.owner_only = true;
        self
    }

    fn blocked_by(mut self, codes: Vec<&'static str>) -> Self {
        self.blocked_by = codes;
        self
    }

    fn as_json(&self, caller_is_owner: bool) -> Value {
        let mut row = json!({
            "id": self.id,
            "group": self.group,
            "state": match self.reading { Reading::Ok => "ok", Reading::Malformed => "malformed", Reading::Unreadable => "unreadable" },
            "value": Value::from(self.value),
            "default": Value::from(self.default),
            "values": self.values,
            "whoMayChange": if self.owner_only { "owner" } else { "owner_admins" },
            "youMayChange": !self.fixed && (caller_is_owner || !self.owner_only),
            "home": self.home,
        });
        if let Some((least, most)) = self.range { row["range"] = json!([least, most]); }
        if let Some(count) = self.count { row["count"] = json!(count); }
        if let Some(until) = &self.until { row["until"] = json!(until); }
        if !self.blocked_by.is_empty() { row["blockedBy"] = json!(self.blocked_by); }
        row
    }
}

fn word(on: bool) -> &'static str {
    if on { "on" } else { "off" }
}

/// `admin_policies.json` as it is now, for one question only: can the setting
/// be read? What holds is asked from the function that enforces it.
struct Policies(Option<Map<String, Value>>);

impl Policies {
    async fn read(data_dir: &str) -> Self {
        Self(match tokio::fs::read(Path::new(data_dir).join(POLICIES)).await {
            Ok(bytes) => serde_json::from_slice(&bytes).ok(),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(Map::new()),
            Err(_) => None,
        })
    }

    fn reading(&self, key: &str, fits: impl Fn(&Value) -> bool) -> Reading {
        match &self.0 {
            None => Reading::Unreadable,
            Some(policies) if policies.get(key).is_none_or(fits) => Reading::Ok,
            Some(_) => Reading::Malformed,
        }
    }

    /// A setting that is one yes or no.
    fn switch(&self, key: &str, field: &str) -> Reading {
        self.reading(key, |saved| saved.get(field).is_some_and(Value::is_boolean))
    }
}

/// Admin › Rules overview. 401 without a person's sign-in (a bot's key and an
/// AI app's are not one), 403 for a guest, a member or a moderator.
pub async fn get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let caller = match super::admin::admin_auth(&headers, &state).await {
        Ok(caller) => caller,
        Err(refusal) => return refusal,
    };
    let caller_is_owner = state.is_owner(caller).await;
    let (rules, unreadable) = read_rules(&state).await;
    Json(json!({
        "observedAt": chrono::Utc::now().to_rfc3339(),
        "unreadableFiles": unreadable,
        // The ones the owner can start again from this page.
        "startAgainFiles": super::admin::can_start_again(&state, &unreadable),
        "blockedByCodes": BLOCKED_BY,
        "rules": rules.iter().map(|rule| rule.as_json(caller_is_owner)).collect::<Vec<_>>(),
        "elsewhere": ELSEWHERE.iter().map(|(id, reason, home, _)| json!({ "id": id, "reason": reason, "home": home })).collect::<Vec<_>>(),
    }))
    .into_response()
}

/// Every rule as it holds now, and the settings files that cannot be read.
/// Settings are read one after the other; no lock is held across two of them.
async fn read_rules(state: &AppState) -> (Vec<Rule>, Vec<&'static str>) {
    let data_dir = state.config.data_dir.as_str();
    let policies = Policies::read(data_dir).await;
    let center = server_center::rules_overview(data_dir);
    let ai_spaces = crate::ai_spaces::load(data_dir);
    let unreadable = crate::small_files::damaged(state).await;
    let mut rows = Vec::new();

    // ── Joining ─────────────────────────────────────────────────────────────
    rows.extend(joining(state, &policies));
    rows.push(Rule::new("joining", "guest_access_opening", "admin_policies.json#guest_access_opening", "settings:admin")
        .admins_too(false, state.admins_may_open_guest_access().await)
        .read_as(policies.switch("guest_access_opening", "adminsMayOpen"))
        .owner_only());
    rows.push(raid_mode(data_dir, center.as_ref().ok()));
    let center_reading = if center.is_ok() { Reading::Ok } else { Reading::Unreadable };
    rows.push(Rule::new("joining", "rules_acknowledgement", "server_center.json#communityRules.requireAckBeforePosting", "admin:moderation")
        .words(&["on", "off", "on_without_rules_text", "refusing"], "off", match &center {
            Err(_) => "refusing",
            Ok(center) if !center.acknowledgement_required => "off",
            Ok(center) if center.has_rules_text => "on",
            Ok(_) => "on_without_rules_text",
        })
        .read_as(center_reading));
    rows.push(Rule::new("joining", "desk_before_sign_in", "admin_policies.json#reference_desk_visibility", "admin:branding")
        .words(&["before_sign_in", "signed_in_only"], "before_sign_in",
            if state.desk_shown_before_sign_in().await { "before_sign_in" } else { "signed_in_only" })
        .read_as(policies.switch("reference_desk_visibility", "beforeSignIn")));
    rows.push(Rule::new("joining", "look_alike_names", "admin_policies.json#account_names", "admin:users")
        .on_off(true, state.look_alike_names_refused().await)
        .read_as(policies.switch("account_names", "refuseLookAlikes"))
        .owner_only());
    let guests = state.guest_media_policy().await;
    rows.push(Rule::new("joining", "guest_profile_images", "admin_policies.json#guest_profile_images", "settings:admin")
        .on_off(true, guests.images_allowed)
        .read_as(policies.switch("guest_profile_images", "guestImagesAllowed"))
        .owner_only());
    rows.push(Rule::new("joining", "guest_default_media", "admin_policies.json#guest_default_media", "settings:admin")
        .words(&["none", "picture", "banner", "both"], "none", match (&guests.avatar_url, &guests.banner_url) {
            (None, None) => "none",
            (Some(_), None) => "picture",
            (None, Some(_)) => "banner",
            (Some(_), Some(_)) => "both",
        })
        .read_as(policies.reading("guest_default_media", |saved| saved.is_object()
            && ["avatarUrl", "bannerUrl"].iter().all(|field| user::profile_image_url(&saved[*field], field).is_ok()))));

    // ── Staff ───────────────────────────────────────────────────────────────
    rows.push(Rule::new("staff", "staff_peer_actions", "admin_policies.json#staff_peer_actions", "admin:roles")
        .on_off(false, state.admin_peer_actions_granted().await)
        .read_as(policies.switch("staff_peer_actions", "adminsOnAdmins"))
        .owner_only());
    rows.push(Rule::new("staff", "report_handling", "admin_policies.json#report_handling", "admin:moderation")
        .words(&["mods_and_admins", "admins_only"], "mods_and_admins",
            if state.moderators_handle_reports().await { "mods_and_admins" } else { "admins_only" })
        .read_as(policies.switch("report_handling", "moderatorsHandle"))
        .owner_only());
    rows.push(Rule::new("staff", "channel_deletion", "admin_policies.json#channel_deletion", "admin:channels")
        .admins_too(false, state.admins_may_delete_channels().await)
        .read_as(policies.switch("channel_deletion", "adminsMayDelete"))
        .owner_only());
    rows.push(Rule::new("staff", "call_helper_machines", "admin_policies.json#call_helper_machines", "admin:infrastructure")
        .admins_too(true, state.admins_may_add_call_helpers().await)
        .read_as(policies.switch("call_helper_machines", "adminsMayAdd"))
        .owner_only());
    rows.push(Rule::new("staff", "ai_space_marking", "admin_policies.json#ai_space_marking", "admin:ai")
        .admins_too(true, state.admins_may_mark_ai_spaces().await)
        .read_as(policies.switch("ai_space_marking", "adminsMayMark"))
        .owner_only());

    // ── Safety and privacy ──────────────────────────────────────────────────
    let refusing_or = |known: Option<&'static str>| known.unwrap_or("refusing");
    let mut filters = Rule::new("safety", "word_filters", "server_center.json#safety.enabled", "admin:safety")
        .words(&["on", "off", "refusing"], "off", refusing_or(center.as_ref().ok().map(|center| word(center.filters_on))))
        .read_as(center_reading);
    filters.count = center.as_ref().ok().map(|center| center.filters);
    rows.push(filters);
    let filters_off = center.as_ref().is_ok_and(|center| !center.filters_on);
    let for_admins = state.safety_rules_for_admins().await;
    rows.push(Rule::new("safety", "word_filters_for_admins", "admin_policies.json#safety_rules_for_admins", "admin:safety")
        .words(&["skip", "block", "full"], "skip", match for_admins {
            SafetyAdminMode::Skip => "skip",
            SafetyAdminMode::Block => "block",
            SafetyAdminMode::Full => "full",
        })
        .read_as(policies.reading("safety_rules_for_admins", |saved| serde_json::from_value::<SafetyAdminMode>(saved["mode"].clone()).is_ok()))
        .blocked_by(if filters_off && for_admins != SafetyAdminMode::Skip { vec!["word_filters_off"] } else { vec![] })
        .owner_only());
    // Word filters are asked for private chats too, so without the file the
    // server refuses those messages as well.
    rows.push(Rule::new("safety", "private_chat_word_filters", "server_center.json#privacy.privateContentAutomation", "admin:privacy")
        .words(&["on", "off", "refusing"], "off", refusing_or(center.as_ref().ok().map(|center| word(center.private_content_automation))))
        .read_as(center_reading)
        .blocked_by(match &center {
            Ok(center) if center.private_content_automation && !center.filters_on => vec!["word_filters_off"],
            _ => vec![],
        }));
    rows.push(Rule::new("safety", "report_snapshot_days", "server_center.json#privacy.reportEvidenceDays", "admin:privacy")
        .words(&["until_removed", "1", "7", "30", "90"], "until_removed", match server_center::report_evidence_days(state).await {
            Some(1) => "1",
            Some(7) => "7",
            Some(30) => "30",
            Some(90) => "90",
            _ => "until_removed",
        })
        .read_as(center_reading));
    rows.push(default_retention(data_dir, center_reading));
    // One setting with two values: saved under its policy name, in a file of its
    // own. Each row names one of the two.
    let file_links = state.upload_links.policy();
    let link_reading = |state| match state {
        upload_links::FieldState::Ok => Reading::Ok,
        upload_links::FieldState::Malformed => Reading::Malformed,
        upload_links::FieldState::Unreadable => Reading::Unreadable,
    };
    rows.push(Rule::new("safety", "plain_upload_links", "admin_policies.json#upload_links", "admin:storage")
        .on_off(true, file_links.plain_links_work)
        .read_as(link_reading(file_links.plain_state))
        .owner_only());
    rows.push(Rule::new("safety", "upload_link_lifetime", upload_links::FILE, "admin:storage")
        .number(upload_links::LINK_HOURS_DEFAULT as u32, file_links.link_hours() as u32, upload_links::LINK_HOURS_MAX as u32)
        .read_as(link_reading(file_links.hours_state))
        .owner_only());
    let erased = state.deleted_message_files_are_erased().await;
    rows.push(Rule::new("safety", "erase_deleted_message_files", "admin_policies.json#erase_deleted_message_files", "admin:storage")
        .on_off(false, erased == Some(true))
        .read_as(policies.switch("erase_deleted_message_files", "eraseFromDisk"))
        .owner_only());
    rows.push(Rule::new("safety", "upload_share", "admin_policies.json#upload_share", "admin:storage")
        .number(upload_share::Share::DEFAULT.percent, upload_share::current(data_dir).await.percent, 100)
        .read_as(policies.reading(upload_share::KEY, |saved| upload_share::Share::read(saved).is_some()))
        .owner_only());
    let center = center.ok();
    rows.push(statement("analytics", "server_center.json#privacy.analyticsMode", &["off", "local_aggregate"],
        center.as_ref().map(|center| center.analytics_mode.as_str())));
    rows.push(statement("external_processing", "server_center.json#privacy.externalProcessing", &["none", "declared_integrations"],
        center.as_ref().map(|center| center.external_processing.as_str())));

    // ── AI and bots ─────────────────────────────────────────────────────────
    rows.push(Rule::new("ai", "bots_paused", "admin_policies.json#bots_paused", "admin:ai")
        .words(&["running", "paused"], "running", if state.bots_paused().await { "paused" } else { "running" })
        .read_as(policies.switch("bots_paused", "paused"))
        .owner_only());
    rows.push(Rule::new("ai", "ai_spaces_default", "ai_spaces.json#default", "admin:ai")
        // Without the file every room is closed to AI accounts.
        .words(&["ai", "human"], "ai", ai_spaces.as_ref().map_or("human", |spaces| spaces.default.as_str()))
        .read_as(if ai_spaces.is_ok() { Reading::Ok } else { Reading::Unreadable })
        .owner_only());
    let crate::state::AiTalkPolicy { on: may_talk, members_call_owners, limits } = state.ai_talk_policy().await;
    rows.push(Rule::new("ai", "bot_wake", "admin_policies.json#bot_wake", "admin:ai")
        .on_off(true, may_talk)
        .read_as(policies.switch("bot_wake", "ownerBotsWakeEachOther"))
        .owner_only());
    rows.push(Rule::new("ai", "member_ais_call_server_ais", "admin_policies.json#bot_wake", "admin:ai")
        .on_off(false, members_call_owners)
        // Left out in what an older server saved.
        .read_as(policies.reading("bot_wake", |saved| saved.get("ownerBotsWakeEachOther").is_some_and(Value::is_boolean) && saved.get("memberAisWakeOwnerBots").is_none_or(Value::is_boolean)))
        .owner_only());
    rows.push(Rule::new("ai", "member_ai_placement", "admin_policies.json#member_ai_placement", "admin:ai")
        .on_off(true, state.member_ai_placement_allowed().await)
        .read_as(policies.switch("member_ai_placement", "membersMayPlace"))
        .owner_only());
    use crate::bot_conversation::{Limits, MAX_IN_A_ROW, MAX_PER_MINUTE};
    let limits_reading = policies.reading("ai_conversation_limits", |saved| Limits::read(saved).is_some());
    for (id, default, now, most) in [
        ("ai_chain_depth", Limits::DEFAULT.chain_depth, limits.chain_depth, MAX_IN_A_ROW),
        ("ai_floor_posts", Limits::DEFAULT.floor_posts, limits.floor_posts, MAX_IN_A_ROW),
        ("ai_room_posts", Limits::DEFAULT.room_posts_per_minute, limits.room_posts_per_minute, MAX_PER_MINUTE),
        ("ai_server_posts", Limits::DEFAULT.server_posts_per_minute, limits.server_posts_per_minute, MAX_PER_MINUTE),
    ] {
        rows.push(Rule::new("ai", id, "admin_policies.json#ai_conversation_limits", "admin:ai")
            .number(default, now, most).read_as(limits_reading).owner_only());
    }
    use crate::bot_surface_limits::{self, Limits as SurfaceLimits};
    let surface = bot_surface_limits::current(data_dir).await;
    let surface_reading = policies.reading("bot_surface_limits", |saved| SurfaceLimits::read(saved).is_some());
    for (id, default, now, most) in [
        ("ai_forum_wait", SurfaceLimits::DEFAULT.forum_wait_after, surface.forum_wait_after, MAX_IN_A_ROW),
        ("ai_room_writes", SurfaceLimits::DEFAULT.writes_per_minute_per_room, surface.writes_per_minute_per_room, MAX_PER_MINUTE),
    ] {
        rows.push(Rule::new("ai", id, "admin_policies.json#bot_surface_limits", "admin:ai")
            .number(default, now, most).read_as(surface_reading).owner_only());
    }
    rows.push(Rule::new("ai", "bot_blob_downloads", "admin_policies.json#bot_blob_downloads", "admin:storage")
        .on_off(true, state.bot_blob_downloads_allowed().await)
        .read_as(policies.switch("bot_blob_downloads", "botsMayDownload"))
        .owner_only());
    rows.push(Rule::new("ai", "bot_activity_log", "admin_policies.json#bot_activity_log", "admin:privacy")
        .words(&["masked", "shown"], "masked", if state.bot_log_keeps_private_chat_ids().await { "shown" } else { "masked" })
        .read_as(policies.switch("bot_activity_log", "keepPrivateChatIds"))
        .owner_only());

    // ── Features ────────────────────────────────────────────────────────────
    rows.push(payments_access(state, &policies).await);
    let office = Rule::new("features", "office_tools", "workspace settings", "settings:admin");
    rows.push(match workspace::office_tools(state) {
        Ok((sheets, present)) => office.words(OFFICE, "off", match (sheets, present) {
            (false, false) => "off",
            (true, false) => "sheets",
            (false, true) => "present",
            (true, true) => "both",
        }),
        // The server then refuses both.
        Err(_) => office.words(OFFICE, "off", "refusing").read_as(Reading::Unreadable),
    });
    rows.push(Rule::new("features", "volunteer_boosting", "volunteer_boosters.json", "admin:infrastructure")
        .on_off(false, boosters::is_on(state).await));
    // What the server is doing now. A damaged addons.json counts as "all off";
    // it is named above, and so is a damaged lore_roles.json, which counts as
    // the strict side from the start of the server on.
    let running = addons::runtime_flags(state).await;
    let lore_built = cfg!(feature = "wabi-lore");
    let lore_saved = state.addon_enabled("lore", Some("WABI_LORE_ENABLED"), false).await;
    rows.push(addon("addon_steam", running.steam_enabled, env_override(Some("WABI_STEAM_ENABLED")), true, None));
    rows.push(addon("addon_game_search", running.game_search_enabled, env_override(Some("WABI_GAME_SEARCH_ENABLED")), true, None));
    rows.push(addon("addon_project_workers", running.project_workers_enabled, env_override(Some("WABI_PROJECT_WORKERS_ENABLED")), true, None));
    rows.push(addon("addon_game_sync", running.game_sync_enabled, env_override(Some("WABI_GAME_SYNC_ENABLED")), true, None));
    rows.push(addon("addon_tailcat", running.tailcat_enabled, None, true, None));
    rows.push(addon("addon_lore", running.lore_enabled, env_override(Some("WABI_LORE_ENABLED")), lore_built, Some(lore_saved)));
    let without_lore = || if lore_built { vec![] } else { vec!["not_in_this_build"] };
    rows.push(Rule::new("features", "lore_default_access", "lore_roles.json#defaultPolicy", "lore")
        .words(&["view", "open"], "view", if state.lore_roles.default_policy_is_open() { "open" } else { "view" })
        .blocked_by(without_lore()));
    rows.push(Rule::new("features", "lore_guest_file_changes", "lore_roles.json#guestFileChanges", "lore")
        .on_off(false, state.lore_roles.guest_file_changes_allowed())
        .blocked_by(without_lore()));
    (rows, unreadable)
}

/// Who may join: an account of their own, and as a guest.
fn joining(state: &AppState, policies: &Policies) -> [Rule; 2] {
    let new = |id, default| Rule::new("joining", id, "admin_policies.json#auth_policy", "settings:admin")
        .words(if id == "join_mode" { &["open", "invite", "closed", "refusing"] } else { &["on", "off", "refusing"] }, default, "refusing");
    let (mut join, mut guest) = (new("join_mode", "open"), new("guest_access", "off"));
    let (Ok(rule), Ok(saved)) = (auth::sign_up_rule(state), auth::load_auth_policy(state)) else {
        // Both routes refuse everybody on such a setting.
        let reading = if policies.0.is_none() { Reading::Unreadable } else { Reading::Malformed };
        return [join.read_as(reading), guest.read_as(reading)];
    };
    let guests_on = saved.get("allowGuest").and_then(Value::as_bool) == Some(true);
    join.value = Shown::Word(if rule.closed { "closed" } else if rule.invite { "invite" } else { "open" });
    let raid = server_center::raid_mode_active(&state.config.data_dir);
    let mut why = Vec::new();
    match raid {
        Err(_) => why.push("server_center_unreadable"),
        Ok(true) => why.push("raid_mode"),
        Ok(false) => {}
    }
    if rule.desktop { why.push("desktop_host"); }
    // Closed is closed, for people with an invitation too.
    if !rule.closed { join.blocked_by = why.clone(); }
    guest.value = Shown::Word(word(guests_on));
    // The guest route's own answer decides; the reasons only explain it.
    if guests_on && !matches!(auth::guest_admission_refusal(state), Ok(None)) {
        if rule.invite || saved.get("mode").and_then(Value::as_str) == Some("closed") { why.push("join_mode"); }
        // Refused for a reason this list does not know: then it is not on.
        if why.is_empty() { guest.value = Shown::Word("off"); }
        guest.blocked_by = why;
    }
    [join, guest]
}

fn raid_mode(data_dir: &str, center: Option<&server_center::RulesOverview>) -> Rule {
    let rule = Rule::new("joining", "raid_mode", "server_center.json#raidMode.until", "admin:moderation");
    let active = server_center::raid_mode_active(data_dir);
    let reading = if active.is_ok() { Reading::Ok } else { Reading::Unreadable };
    let on = active.as_ref().is_ok_and(|on| *on);
    let mut rule = rule.words(&["on", "off", "refusing"], "off", if active.is_err() { "refusing" } else { word(on) }).read_as(reading);
    rule.until = center.filter(|_| on).and_then(|center| center.raid_until.clone());
    rule
}

const RETENTION: &[&str] = &["live", "1h", "24h", "7d", "30d", "forever", "other", "refusing"];

/// How long messages in a new room are kept.
fn default_retention(data_dir: &str, file: Reading) -> Rule {
    let rule = Rule::new("safety", "default_retention", "server_center.json#privacy.defaultRetention", "admin:privacy");
    match server_center::privacy_default_retention(data_dir) {
        // A length only a hand edit can give works all the same.
        Ok(label) => rule.words(RETENTION, "24h", RETENTION.iter().copied()
            .find(|known| *known == label && *known != "refusing").unwrap_or("other")).read_as(file),
        Err(_) => rule.words(RETENTION, "24h", "refusing")
            .read_as(if file == Reading::Ok { Reading::Malformed } else { file }),
    }
}

/// What members are told about data use. The server does nothing with it, so
/// when it cannot be read there is nothing to say; the first word is the
/// default.
fn statement(id: &'static str, setting: &'static str, values: &'static [&'static str], saved: Option<&str>) -> Rule {
    let mut rule = Rule::new("safety", id, setting, "admin:privacy").words(values, values[0], values[0]).blocked_by(vec!["statement_only"]);
    let Some(saved) = saved else {
        rule.value = Shown::Unknown;
        return rule.read_as(Reading::Unreadable);
    };
    match values.iter().find(|known| **known == saved) {
        Some(known) => rule.value = Shown::Word(known),
        None => (rule.value, rule.reading) = (Shown::Unknown, Reading::Malformed),
    }
    rule
}

const OFFICE: &[&str] = &["off", "sheets", "present", "both", "refusing"];
const PAYMENTS: &[&str] = &["on", "on_with_guests", "on_restricted", "on_restricted_with_guests", "off", "refusing"];

/// Reads without copying an older saved value into the database.
async fn payments_access(state: &AppState, policies: &Policies) -> Rule {
    let rule = Rule::new("features", "payments", "admin_policies.json#payments_access", "admin:payments");
    match payments::load_access_policy(state, false).await {
        Ok(policy) => rule.words(PAYMENTS, "on", payments_word(&policy)),
        Err(_) => rule.words(PAYMENTS, "on", "refusing")
            .read_as(if policies.0.is_none() { Reading::Unreadable } else { Reading::Malformed }),
    }
}

/// Everybody with an account holds the role `member`, so a list with it lets
/// them all in. A guest needs the guest switch and the role `guest`.
fn payments_word(policy: &payments::PaymentAccessPolicy) -> &'static str {
    let lets_in = |role: &str| policy.allowed_role_names.iter().any(|allowed| allowed == role);
    let guests = policy.allow_guest && lets_in("guest");
    let some = ["owner", "admin", "mod"].into_iter().any(lets_in);
    match (policy.enabled, lets_in("member"), some, guests) {
        (false, ..) | (true, false, false, false) => "off",
        (true, true, _, false) => "on",
        (true, true, _, true) => "on_with_guests",
        (true, false, _, false) => "on_restricted",
        (true, false, _, true) => "on_restricted_with_guests",
    }
}

/// `running` is what the server does now. `saved` is given for the one add-on
/// that reads its switch when the server starts.
fn addon(id: &'static str, running: bool, env: Option<bool>, built: bool, saved: Option<bool>) -> Rule {
    // Looking up a game by name is the only one that is on from the start.
    let mut rule = Rule::new("features", id, "addons.json", "settings:addons").on_off(id == "addon_game_search", running);
    if env.is_some() {
        rule.fixed = true;
        rule.blocked_by.push("set_on_server_machine");
    }
    if !built {
        rule.blocked_by.push("not_in_this_build");
    } else if saved.is_some_and(|saved| saved != running) {
        rule.blocked_by.push("applies_after_restart");
    }
    rule
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    #[test]
    fn an_addon_says_what_its_switch_cannot_do() {
        let plain = addon("addon_steam", true, None, true, None);
        assert_eq!((plain.value, plain.blocked_by.len(), plain.as_json(false)["youMayChange"].clone()), (Shown::Word("on"), 0, json!(true)));
        for env in [true, false] {
            let fixed = addon("addon_steam", env, Some(env), true, None);
            assert_eq!(fixed.blocked_by, ["set_on_server_machine"]);
            assert_eq!(fixed.as_json(true)["youMayChange"], false, "the switch in the app does nothing, for the owner either");
        }
        assert_eq!(addon("addon_lore", false, None, false, Some(true)).blocked_by, ["not_in_this_build"]);
        assert_eq!(addon("addon_lore", false, None, true, Some(true)).blocked_by, ["applies_after_restart"]);
        assert_eq!(addon("addon_lore", true, None, true, Some(false)).blocked_by, ["applies_after_restart"]);
        assert!(addon("addon_lore", true, None, true, Some(true)).blocked_by.is_empty());
    }

    /// Files that hold what people did or made, or what machines are paired:
    /// no setting is in them.
    const DATA_FILES: &[&str] = &[
        "blacklist.txt", "blob_registry.json", "bots.json", "community_setup.json", "conversation_hidden.json", "field_sessions_v1.json", "guest-places.json", "job_queue.json",
        "media_rooms.json", "node_registry.json", "owner_handover.json", "staff-password-resets-v1.json",
        "tailcat/invitations.json", "tailcat/keys.json", "upload_closings.json", "upload_registry.json",
    ];
    /// The same for fields of the files that hold settings too.
    const DATA_FIELDS: &[&str] = &[
        "server_center.json#reports", "server_center.json#rulesAcknowledged", "server_center.json#communityRolesRevision",
        "server_center.json#memberActions", "server_center.json#reportFiles",
        "server_center.json#memberCommunityRoles", "server_center.json#welcomePending",
        // Whether the owner went through the first-time set-up. Not named under
        // "Also set elsewhere", which admins read too.
        "server_center.json#ownerSetupPending",
        // The word filters themselves: the page shows how many are on.
        "server_center.json#safety.rules",
        // The rules text: the page shows whether there is one.
        "server_center.json#communityRules.text", "server_center.json#communityRules.revision",
        // Has one value; the save route refuses every other.
        "server_center.json#privacy.reportEvidencePreservation",
        "ai_spaces.json#changes", "ai_spaces.json#defaultSince",
    ];

    /// Every place a setting is saved, read out of the code itself.
    fn every_setting() -> BTreeSet<String> {
        let mut found = BTreeSet::new();
        // The names `/api/admin/policies/{key}` accepts.
        let source = include_str!("admin.rs");
        let accepted = source.split_once("fn is_valid_policy_key").expect("the list of setting names moved").1;
        let accepted = accepted.split_once("\n}").unwrap().0;
        let names: Vec<&str> = accepted.split('"').skip(1).step_by(2).collect();
        assert!(names.len() > 20 && names.contains(&"staff_peer_actions"), "{names:?}");
        found.extend(names.iter().map(|name| format!("{POLICIES}#{name}")));
        for (key, value) in server_center::every_field().as_object().unwrap() {
            match key.as_str() {
                "safety" | "privacy" | "communityRules" | "raidMode" => {
                    found.extend(value.as_object().unwrap().keys().map(|field| format!("{CENTER}#{key}.{field}")));
                }
                _ => { found.insert(format!("{CENTER}#{key}")); }
            }
        }
        let dir = tempfile::tempdir().unwrap();
        let lore = crate::lore_roles::LoreRoleStore::load(dir.path().join("lore_roles.json"));
        found.extend(lore.snapshot().as_object().unwrap().keys().map(|field| format!("lore_roles.json#{field}")));
        let spaces = crate::ai_spaces::AiSpaces { default_since: Some(1), ..Default::default() };
        found.extend(serde_json::to_value(spaces).unwrap().as_object().unwrap().keys().map(|field| format!("{AI_SPACES}#{field}")));
        // Every other file beside the database.
        let split = [POLICIES, CENTER, "lore_roles.json", AI_SPACES];
        found.extend(crate::small_files::FILES.iter().map(|file| file.name).filter(|name| !split.contains(name)).map(str::to_owned));
        // Lives in the database today, under its old name in the rows.
        found.insert("community_roster.json".to_owned());
        found
    }

    /// A new setting fails this until the page shows it or names it with a
    /// reason. What to do: the top of this file.
    #[tokio::test]
    async fn every_setting_has_a_row_or_a_reason() {
        let dir = tempfile::tempdir().unwrap();
        let state = AppState::new(crate::config::ServerConfig {
            host: "127.0.0.1".into(), port: 0,
            data_dir: dir.path().to_string_lossy().into_owned(),
            uploads_dir: dir.path().join("uploads").to_string_lossy().into_owned(),
            jwt_secret: "server-rules-unit-test-only".into(),
            turn_enabled: false, turn_uri: None, turn_secret: None,
            node_id: "test".into(), is_primary: true,
            server_role: crate::config::ServerRole::Authority, authority_url: None,
            admin_user_ids: vec![], blacklist_file: dir.path().join("blacklist").to_string_lossy().into_owned(),
            max_body_size: None, mesh_enabled: false, mesh_peers: vec![],
            lore: crate::config::LoreAddonConfig::default(),
        }).await.unwrap();
        let (rules, unreadable) = read_rules(&state).await;
        assert!(unreadable.is_empty());

        let settings = every_setting();
        let mut named: Vec<&str> = rules.iter().map(|rule| rule.setting).collect();
        named.extend(ELSEWHERE.iter().flat_map(|(.., settings)| settings.iter().copied()));
        let data: Vec<&str> = DATA_FILES.iter().chain(DATA_FIELDS).copied().collect();
        let missing: Vec<_> = settings.iter().filter(|setting| !named.contains(&setting.as_str()) && !data.contains(&setting.as_str())).collect();
        assert!(missing.is_empty(), "Rules overview neither shows nor names {missing:?}");
        // The lists hold nothing that is gone.
        let gone: Vec<_> = named.iter().chain(&data).filter(|name| **name != "workspace settings" && !settings.contains(**name)).collect();
        assert!(gone.is_empty(), "no longer a setting: {gone:?}");

        for id in crate::addon_switches::SWITCHABLE_ADDONS {
            let row = format!("addon_{}", id.replace('-', "_"));
            assert!(rules.iter().any(|rule| rule.id == row), "the add-on switch {id} has no row");
        }
        for rule in &rules {
            assert!(rule.blocked_by.iter().all(|code| BLOCKED_BY.contains(code)), "{}", rule.id);
        }
        for (id, reason, ..) in ELSEWHERE {
            assert!(["not_enforced", "content", "per_item", "server_machine"].contains(reason), "{id}");
        }
    }
}
