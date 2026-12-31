//! Every call of a staff-rank helper in `src/` is classified here, by file,
//! enclosing fn and token. The strict `outranks` is the rank rule; the
//! peer-aware `outranks_or_peer` (the owner's "Admins can act on other
//! admins" switch) may be reached only from a fn listed as Peer, and such a fn
//! names its `PeerAction::` in its own text. A new or moved rank call that is
//! not in the table fails this test, so a forgotten site stays visible; it
//! should be listed as Strict unless the owner approved it for the switch.
//!
//! Classification is per enclosing fn: every row of a Peer fn is Peer, even a
//! strict `.outranks(` kept next to the peer call. Hand-written comparisons
//! through `has_role` / `get_user_role` / `is_admin` are not detected here;
//! the switch-ON behaviour tests in `staff_peer_actions_contract.rs` cover
//! those.
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[allow(dead_code)]
enum Class {
    /// Uses the strict rank rule; must not mention `PeerAction`.
    Strict,
    /// Reaches the peer-aware form for this `PeerAction` variant.
    Peer(&'static str),
    /// A rank helper built on the others.
    Wrapper,
    /// The definition line of a wrapper helper.
    Def,
}
use Class::*;

const TOKENS: &[&str] = &[
    ".outranks(",
    ".outranks_with_owner(",
    ".outranks_or_peer(",
    ".staff_rank(",
    ".staff_rank_with_owner(",
    "voice_moderator_outranks(",
    "voice_relocation_allowed(",
    "can_moderate(",
    "require_author_or_moderator(",
    "lore_rank_refuses(",
    "may_act_on(",
    "may_lift_block(",
    "may_change_keys(",
    "require_bypass_rank(",
    "may_move_run(",
    "member_timeout_access(",
    "member_timeout_lift_check(",
    "staff_refusal_or_peer(",
    "take_out_as_staff(",
    "pin_refusal(",
];

/// (file relative to src, enclosing fn, token, class). One row per call.
const TABLE: &[(&str, &str, &str, Class)] = &[
    ("api/admin.rs", "clear_payment_block", "may_lift_block(", Strict),
    ("api/admin.rs", "create_payment_block", "may_act_on(", Strict),
    ("api/admin.rs", "may_reset_password_of", ".outranks(", Strict),
    ("api/admin.rs", "revoke_upload", ".outranks(", Strict),
    ("api/admin.rs", "revoke_user", ".outranks(", Strict),
    ("api/ai_tools.rs", "member_may_write", "require_bypass_rank(", Strict),
    ("api/albums.rs", "delete_album", "require_author_or_moderator(", Peer("CommunityContent")),
    ("api/albums.rs", "reorder_items", "require_author_or_moderator(", Strict),
    ("api/albums.rs", "require_item_right", "require_author_or_moderator(", Strict),
    ("api/boosters.rs", "policy", ".outranks(", Strict),
    ("api/boosters.rs", "stop", ".outranks(", Strict),
    ("api/forum.rs", "can_moderate", ".outranks(", Wrapper),
    ("api/forum.rs", "can_moderate", ".outranks_or_peer(", Wrapper),
    ("api/forum.rs", "can_moderate", "can_moderate(", Def),
    ("api/forum.rs", "delete_post", "can_moderate(", Peer("CommunityContent")),
    ("api/forum.rs", "mark_solution", "can_moderate(", Strict),
    ("api/forum.rs", "update_post", "can_moderate(", Strict),
    ("api/forum_extras.rs", "read", "can_moderate(", Strict),
    ("api/forum_extras.rs", "take_off", "can_moderate(", Strict),
    ("api/gallery.rs", "delete_feedback", "require_author_or_moderator(", Peer("CommunityContent")),
    ("api/gallery.rs", "delete_work", "require_author_or_moderator(", Peer("CommunityContent")),
    ("api/gallery.rs", "edit_work", "require_author_or_moderator(", Strict),
    ("api/gallery.rs", "require_author_or_moderator", ".outranks(", Wrapper),
    ("api/gallery.rs", "require_author_or_moderator", ".outranks_or_peer(", Wrapper),
    ("api/gallery.rs", "require_author_or_moderator", "require_author_or_moderator(", Def),
    ("api/incidents.rs", "resolve_incident", "require_author_or_moderator(", Strict),
    ("api/incidents.rs", "update_incident", "require_author_or_moderator(", Strict),
    ("api/lore.rs", "create_repo", "lore_rank_refuses(", Strict),
    ("api/lore.rs", "delete_repo", "lore_rank_refuses(", Strict),
    // Moved out of import_repo (3ed3e3c), unchanged: strict rank against the repo creator.
    ("api/lore.rs", "import_adoption_allowed", "lore_rank_refuses(", Strict),
    ("api/lore.rs", "link_repo", "lore_rank_refuses(", Strict),
    ("api/lore.rs", "lore_rank_refuses", ".outranks(", Strict),
    ("api/lore.rs", "lore_rank_refuses", ".staff_rank(", Strict),
    ("api/lore.rs", "lore_rank_refuses", "lore_rank_refuses(", Def),
    ("api/lore.rs", "revoke_connect_token", "lore_rank_refuses(", Strict),
    // Taking another admin's AI out of a room, and whether the screen offers it.
    ("api/meetings.rs", "may_change", ".outranks(", Peer("CommunityContent")),
    ("api/meetings.rs", "may_change", ".outranks_or_peer(", Peer("CommunityContent")),
    ("api/member_ai.rs", "remove_from_room", "take_out_as_staff(", Peer("RemoveAiFromRoom")),
    ("api/member_ai.rs", "take_out_as_staff", "staff_refusal_or_peer(", Wrapper),
    ("api/member_ai.rs", "take_out_as_staff", "take_out_as_staff(", Def),
    ("api/room_ai_accounts.rs", "accounts", "staff_refusal_or_peer(", Peer("RemoveAiFromRoom")),
    ("api/payments/access.rs", "may_act_on", ".outranks_with_owner(", Strict),
    ("api/payments/access.rs", "may_act_on", "may_act_on(", Def),
    ("api/payments/access.rs", "may_lift_block", "may_act_on(", Strict),
    ("api/payments/access.rs", "may_lift_block", "may_lift_block(", Def),
    ("api/payments/handlers.rs", "clear_user_block", "may_lift_block(", Strict),
    ("api/payments/handlers.rs", "create_user_block", "may_act_on(", Strict),
    ("api/payments/intents.rs", "confirm_intent", "may_act_on(", Strict),
    ("api/payments/intents.rs", "reject_intent", "may_act_on(", Strict),
    ("api/profile_page.rs", "remove_page", ".outranks(", Strict),
    ("api/project_runs.rs", "control", ".outranks(", Strict),
    // Sending a request on to another bot (question 32): strict, no peer switch.
    ("api/project_runs.rs", "control", "may_move_run(", Strict),
    ("api/project_runs.rs", "list", "may_move_run(", Strict),
    ("api/project_runs.rs", "may_move_run", ".outranks(", Strict),
    ("api/project_runs.rs", "may_move_run", "may_move_run(", Def),
    ("api/project_runs.rs", "step", "require_bypass_rank(", Strict),
    ("api/server_center.rs", "add_staff_comment", ".outranks(", Strict),
    ("api/server_center.rs", "apply_report_action", ".outranks(", Peer("ChannelRestriction")),
    ("api/server_center.rs", "apply_report_action", ".outranks_or_peer(", Peer("ChannelRestriction")),
    ("api/server_center.rs", "apply_report_action", "staff_refusal_or_peer(", Peer("ChannelRestriction")),
    ("api/server_center.rs", "commit_member_roles", ".outranks(", Strict),
    // Seeing and ending a member's timeouts, from a report or a profile.
    ("api/server_center.rs", "apply_report_action", "member_timeout_lift_check(", Peer("ChannelRestriction")),
    ("api/server_center.rs", "get_member_timeouts", "member_timeout_access(", Peer("ChannelRestriction")),
    ("api/server_center.rs", "get_member_timeouts", "member_timeout_lift_check(", Peer("ChannelRestriction")),
    ("api/server_center.rs", "lift_member_timeouts", "member_timeout_access(", Peer("ChannelRestriction")),
    ("api/server_center.rs", "lift_member_timeouts", "member_timeout_lift_check(", Peer("ChannelRestriction")),
    ("api/server_center.rs", "member_timeout_access", ".outranks(", Wrapper),
    ("api/server_center.rs", "member_timeout_access", ".outranks_or_peer(", Wrapper),
    ("api/server_center.rs", "member_timeout_access", "staff_refusal_or_peer(", Wrapper),
    ("api/server_center.rs", "member_timeout_access", "member_timeout_access(", Def),
    ("api/server_center.rs", "member_timeout_lift_check", "member_timeout_access(", Wrapper),
    ("api/server_center.rs", "member_timeout_lift_check", "member_timeout_lift_check(", Def),
    ("api/server_center.rs", "put_community_roles", ".outranks(", Strict),
    ("api/server_center.rs", "put_community_roles", ".outranks(", Strict),
    ("api/server_center.rs", "put_member_roles", ".outranks(", Strict),
    ("api/server_center.rs", "put_reaction_roles", ".outranks(", Strict),
    // A threshold, not a power over somebody: how word filters treat staff.
    ("api/server_center.rs", "safety_treatment", ".staff_rank(", Strict),
    ("api/server_center.rs", "update_report_status", ".outranks(", Strict),
    ("api/service_access.rs", "admin_save", ".outranks(", Strict),
    ("api/service_access.rs", "admin_save", ".outranks(", Strict),
    ("api/tailcat.rs", "may_change_keys", ".outranks(", Strict),
    ("api/tailcat.rs", "may_change_keys", "may_change_keys(", Def),
    ("api/tailcat.rs", "revoke_key", "may_change_keys(", Strict),
    ("api/tailcat.rs", "set_key_access", "may_change_keys(", Strict),
    ("api/wiki.rs", "delete_page", "require_bypass_rank(", Strict),
    ("api/wiki.rs", "delete_page", "require_author_or_moderator(", Strict),
    ("api/wiki.rs", "require_bypass_rank", ".outranks(", Strict),
    ("api/wiki.rs", "require_bypass_rank", "require_bypass_rank(", Def),
    ("api/wiki.rs", "update_page", "require_bypass_rank(", Strict),
    ("api/workspace_present.rs", "control", ".outranks(", Peer("CommunityContent")),
    ("api/workspace_present.rs", "control", ".outranks(", Peer("CommunityContent")),
    ("api/workspace_present.rs", "control", ".outranks_or_peer(", Peer("CommunityContent")),
    ("api/workspace_present.rs", "control", ".outranks_or_peer(", Peer("CommunityContent")),
    // A test, not a staff power: it asks for a bot's rank, and for its refusal,
    // while a key rotation waits.
    ("auth_extractor.rs", "bot_status_reads_never_wait_behind_a_rotation_queued_on_a_held_bot_credential", ".staff_rank(", Strict),
    ("auth_extractor.rs", "bot_status_reads_never_wait_behind_a_rotation_queued_on_a_held_bot_credential", "require_author_or_moderator(", Strict),
    // Moved out of require_announcement_poster (564a1ad), unchanged: a rank >= 1
    // threshold, no peer switch; a held bot credential ranks 0 without this call.
    ("channel_access.rs", "announcement_poster", ".staff_rank(", Strict),
    // An AI account ranks as its keeper. The peer switch reaches another admin's
    // AI only through the second one.
    ("member_ai.rs", "staff_refusal", ".outranks(", Strict),
    ("member_ai.rs", "staff_refusal_or_peer", ".outranks_or_peer(", Wrapper),
    ("member_ai.rs", "staff_refusal_or_peer", "staff_refusal_or_peer(", Def),
    ("socketio/badges_ops.rs", "handle_assign_badge", ".outranks(", Strict),
    ("socketio/badges_ops.rs", "handle_remove_badge", ".outranks(", Strict),
    ("socketio/breakout_ops.rs", "on_close_breakout_rooms", ".outranks_or_peer(", Peer("VoiceModeration")),
    ("socketio/breakout_ops.rs", "on_create_breakout_rooms", "voice_relocation_allowed(", Peer("VoiceModeration")),
    ("socketio/breakout_ops.rs", "on_move_user_to_breakout", "voice_relocation_allowed(", Peer("VoiceModeration")),
    ("socketio/breakout_ops.rs", "on_move_user_to_voice_channel", "voice_relocation_allowed(", Peer("VoiceModeration")),
    ("socketio/breakout_ops.rs", "voice_relocation_allowed", "voice_moderator_outranks(", Wrapper),
    ("socketio/breakout_ops.rs", "voice_relocation_allowed", "voice_relocation_allowed(", Def),
    ("socketio/group_members_messages.rs", "on_edit_message", ".outranks(", Strict),
    // Asked before the wait for the room's turn and once more after it.
    ("socketio/group_members_messages.rs", "on_toggle_pin", "pin_refusal(", Peer("CommunityContent")),
    ("socketio/group_members_messages.rs", "on_toggle_pin", "pin_refusal(", Peer("CommunityContent")),
    ("socketio/group_members_messages.rs", "pin_refusal", ".outranks(", Wrapper),
    ("socketio/group_members_messages.rs", "pin_refusal", ".outranks_or_peer(", Wrapper),
    ("socketio/group_members_messages.rs", "pin_refusal", "pin_refusal(", Def),
    ("socketio/messages.rs", "on_delete_message", ".outranks(", Peer("CommunityContent")),
    ("socketio/messages.rs", "on_delete_message", ".outranks_or_peer(", Peer("CommunityContent")),
    ("socketio/messages.rs", "may_erase_files", ".outranks(", Strict),
    ("socketio/voice_channels.rs", "on_voice_channel_kick", "voice_moderator_outranks(", Peer("VoiceModeration")),
    ("socketio/voice_moderation.rs", "on_voice_deafen", ".outranks(", Peer("VoiceModeration")),
    ("socketio/voice_moderation.rs", "on_voice_deafen", "voice_moderator_outranks(", Peer("VoiceModeration")),
    ("socketio/voice_moderation.rs", "on_voice_mute", ".outranks(", Peer("VoiceModeration")),
    ("socketio/voice_moderation.rs", "on_voice_mute", "voice_moderator_outranks(", Peer("VoiceModeration")),
    ("socketio/voice_moderation.rs", "on_voice_undeafen", ".outranks(", Peer("VoiceModeration")),
    ("socketio/voice_moderation.rs", "on_voice_undeafen", ".outranks_or_peer(", Peer("VoiceModeration")),
    ("socketio/voice_moderation.rs", "on_voice_unmute", ".outranks(", Peer("VoiceModeration")),
    ("socketio/voice_moderation.rs", "on_voice_unmute", ".outranks_or_peer(", Peer("VoiceModeration")),
    ("socketio/voice_moderation.rs", "voice_moderator_outranks", ".outranks(", Wrapper),
    ("socketio/voice_moderation.rs", "voice_moderator_outranks", ".outranks_or_peer(", Wrapper),
    ("socketio/voice_moderation.rs", "voice_moderator_outranks", "voice_moderator_outranks(", Def),
    ("socketio/wiring_handlers.rs", "handle_admin_ban_user", ".outranks(", Strict),
    ("socketio/wiring_handlers.rs", "handle_admin_unban_user", ".outranks(", Strict),
    // Only the switch allows it, and the target is banned: that stays with the owner.
    ("socketio/wiring_handlers.rs", "handle_assign_role", ".outranks(", Peer("DemoteAdmin")),
    ("socketio/wiring_handlers.rs", "handle_assign_role", ".outranks_or_peer(", Peer("DemoteAdmin")),
    ("socketio/wiring_handlers.rs", "handle_assign_role", ".staff_rank(", Peer("DemoteAdmin")),
    ("socketio/wiring_handlers.rs", "handle_delete_emoji", ".outranks(", Strict),
    ("socketio/wiring_handlers.rs", "handle_remove_role", ".outranks(", Strict),
    ("state.rs", "outranks", ".outranks_with_owner(", Wrapper),
    ("state.rs", "outranks_or_peer", ".outranks_with_owner(", Wrapper),
    ("state.rs", "outranks_or_peer", ".staff_rank_with_owner(", Wrapper),
    ("state.rs", "outranks_or_peer", ".staff_rank_with_owner(", Wrapper),
    ("state.rs", "outranks_with_owner", ".staff_rank_with_owner(", Wrapper),
    ("state.rs", "outranks_with_owner", ".staff_rank_with_owner(", Wrapper),
    ("state.rs", "staff_rank", ".staff_rank_with_owner(", Wrapper),
];

/// Wrappers that take an explicit `peer: Option<PeerAction>` argument. Later
/// tasks add a name here when they give the wrapper that parameter.
const PEER_WRAPPERS: &[&str] = &[
    "voice_moderator_outranks",
    "voice_relocation_allowed",
    "can_moderate",
    "require_author_or_moderator",
    "member_timeout_access",
    "member_timeout_lift_check",
    "staff_refusal_or_peer",
    "take_out_as_staff",
    "pin_refusal",
];

/// The rank primitives in state.rs, which take no `peer` argument.
const STATE_PRIMITIVES: &[&str] = &["outranks", "outranks_with_owner", "staff_rank", "outranks_or_peer"];

struct Source {
    rel: String,
    lines: Vec<String>,
}

fn sources() -> Vec<Source> {
    fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                walk(&path, out);
            } else if path.extension().is_some_and(|ext| ext == "rs") {
                out.push(path);
            }
        }
    }
    let root = Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/src"));
    let mut paths = Vec::new();
    walk(root, &mut paths);
    paths.sort();
    assert!(paths.len() > 50, "walked {} files under {}", paths.len(), root.display());
    paths
        .into_iter()
        .map(|path| Source {
            rel: path.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/"),
            lines: std::fs::read_to_string(&path).unwrap().lines().map(str::to_owned).collect(),
        })
        .collect()
}

fn is_comment(line: &str) -> bool {
    line.trim_start().starts_with("//")
}

/// The name of a fn declared on this line: `fn <ident>(` or `fn <ident><`.
fn fn_name(line: &str) -> Option<String> {
    if is_comment(line) {
        return None;
    }
    let bytes = line.as_bytes();
    let mut from = 0;
    while let Some(at) = line[from..].find("fn ") {
        let start = from + at;
        from = start + 3;
        if start > 0 && (bytes[start - 1].is_ascii_alphanumeric() || bytes[start - 1] == b'_') {
            continue;
        }
        let rest = &line[start + 3..];
        let ident: String = rest.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
        if ident.is_empty() || ident.starts_with(|c: char| c.is_ascii_digit()) {
            continue;
        }
        if matches!(rest[ident.len()..].chars().next(), Some('(') | Some('<')) {
            return Some(ident);
        }
    }
    None
}

/// Every fn in a file: (name, its code lines from the fn line up to the next
/// fn line, comment lines dropped).
fn fns(source: &Source) -> Vec<(String, Vec<String>)> {
    let mut out: Vec<(String, Vec<String>)> = Vec::new();
    for line in &source.lines {
        if let Some(name) = fn_name(line) {
            out.push((name, Vec::new()));
        }
        if is_comment(line) {
            continue;
        }
        if let Some((_, body)) = out.last_mut() {
            body.push(line.clone());
        }
    }
    out
}

fn body_of<'a>(sources: &'a [Source], rel: &str, name: &str) -> Vec<String> {
    let source = sources.iter().find(|s| s.rel == rel).unwrap_or_else(|| panic!("{rel} exists"));
    let found: Vec<_> = fns(source).into_iter().filter(|(n, _)| n == name).collect();
    assert_eq!(found.len(), 1, "exactly one fn {name} in {rel}");
    found.into_iter().next().unwrap().1
}

/// (file, enclosing fn, token, is the definition line) for every call.
fn recorded(sources: &[Source]) -> Vec<(String, String, &'static str, bool)> {
    let mut out = Vec::new();
    for source in sources {
        let mut current = String::from("<file>");
        for line in &source.lines {
            if is_comment(line) {
                continue;
            }
            if let Some(name) = fn_name(line) {
                current = name;
            }
            for token in TOKENS {
                let name = token.trim_start_matches('.').trim_end_matches('(');
                let is_def = line.contains(&format!("fn {name}("));
                for _ in line.matches(token) {
                    out.push((source.rel.clone(), current.clone(), *token, is_def));
                }
            }
        }
    }
    out
}

/// Whether `text` names the `PeerAction` type as a whole word (a parameter,
/// a variant or a path), not merely as part of a longer identifier.
fn names_peer_action(text: &str) -> bool {
    let bytes = text.as_bytes();
    let ident = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    text.match_indices("PeerAction").any(|(at, word)| {
        let end = at + word.len();
        (at == 0 || !ident(bytes[at - 1])) && (end == bytes.len() || !ident(bytes[end]))
    })
}

/// Problems in the table itself, independent of the source: a call of the
/// peer form listed as Strict, and a peer wrapper whose callers are not
/// tracked because its name is not a token. A Strict caller of a peer wrapper
/// is allowed here; `strict_wrapper_call_problems` requires it to pass a
/// literal `None` as `peer`.
fn table_problems(table: &[(&str, &str, &str, Class)], tokens: &[&str], peer_wrappers: &[&str]) -> Vec<String> {
    let mut problems = Vec::new();
    for wrapper in peer_wrappers {
        let token = format!("{wrapper}(");
        if !tokens.contains(&token.as_str()) {
            problems.push(format!("peer wrapper {wrapper} is not in TOKENS, so its callers are not classified"));
        }
    }
    for (rel, name, token, class) in table {
        if *token == ".outranks_or_peer(" && *class == Strict {
            problems.push(format!("{rel} {name} {token} reaches the peer form but is listed as Strict"));
        }
    }
    problems
}

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// A Strict caller of a peer wrapper must pass a literal `None` as `peer`
/// (its last argument). Anything else, even an `Option<PeerAction>` obtained
/// without naming the type, is reported, as is a call whose argument list
/// cannot be read to its closing `)`.
fn strict_wrapper_call_problems(rel: &str, name: &str, body: &[String], peer_wrappers: &[&str]) -> Vec<String> {
    let text = body.join("\n");
    let bytes = text.as_bytes();
    let mut problems = Vec::new();
    for wrapper in peer_wrappers {
        let call = format!("{wrapper}(");
        for (at, _) in text.match_indices(&call) {
            if at > 0 && is_ident_byte(bytes[at - 1]) {
                continue;
            }
            if text[..at].ends_with("fn ") {
                continue;
            }
            // Split the arguments at top-level commas up to the matching `)`.
            let open = at + call.len();
            let (mut depth, mut start, mut args, mut closed) = (0i32, open, Vec::new(), false);
            for (offset, b) in bytes[open..].iter().enumerate() {
                match b {
                    b'(' | b'[' | b'{' => depth += 1,
                    b')' if depth == 0 => {
                        args.push(text[start..open + offset].trim());
                        closed = true;
                        break;
                    }
                    b')' | b']' | b'}' => depth -= 1,
                    b',' if depth == 0 => {
                        args.push(text[start..open + offset].trim());
                        start = open + offset + 1;
                    }
                    _ => {}
                }
            }
            if args.last() == Some(&"") {
                args.pop(); // trailing comma
            }
            let passes_none = closed && args.last() == Some(&"None");
            if !passes_none {
                problems.push(format!("{rel} {name}: Strict call of {wrapper} without a literal None as peer"));
            }
        }
    }
    problems
}

/// Callers of a Peer fn other than the socket dispatcher or another fn the
/// table classifies as Peer or Wrapper: such a caller would reach the switch
/// without being classified and without naming `PeerAction` itself. A test may
/// call one as the dispatcher does; it is in no server.
fn untracked_peer_callers(sources: &[Source], per_fn: &BTreeMap<(&str, &str), Class>) -> Vec<String> {
    let mut problems = Vec::new();
    for ((_, name), class) in per_fn {
        if !matches!(class, Peer(_)) {
            continue;
        }
        let call = format!("{name}(");
        let def = format!("fn {name}(");
        for source in sources {
            let mut current = String::from("<file>");
            let (mut marked, mut in_a_test) = (false, false);
            for line in &source.lines {
                if is_comment(line) {
                    continue;
                }
                marked |= line.trim_start().starts_with("#[test]") || line.trim_start().starts_with("#[tokio::test");
                if let Some(n) = fn_name(line) {
                    current = n;
                    in_a_test = std::mem::take(&mut marked);
                }
                if in_a_test {
                    continue;
                }
                let bytes = line.as_bytes();
                let hits = line
                    .match_indices(&call)
                    .filter(|(at, _)| *at == 0 || !(is_ident_byte(bytes[at - 1]) || bytes[at - 1] == b'.'))
                    .filter(|(at, _)| !line[..*at + call.len()].ends_with(&def))
                    .count();
                if hits == 0 {
                    continue;
                }
                let dispatcher = source.rel == "socketio/wiring.rs" && current == "create_socket_layer";
                let classified =
                    matches!(per_fn.get(&(source.rel.as_str(), current.as_str())), Some(Peer(_) | Wrapper));
                if !dispatcher && !classified {
                    problems.push(format!(
                        "Peer fn {name} is called from {} {current}; make it a Wrapper in PEER_WRAPPERS and TOKENS \
                         with a `peer: Option<` argument",
                        source.rel
                    ));
                }
            }
        }
    }
    problems
}

/// Calls of the peer form not written as a method call (`.outranks_or_peer(`)
/// or its definition, e.g. `AppState::outranks_or_peer(&state, ..)`, which the
/// token count would not see.
fn hidden_peer_calls(rel: &str, lines: &[String]) -> Vec<String> {
    let mut problems = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        if is_comment(line) {
            continue;
        }
        let total = line.matches("outranks_or_peer").count();
        let seen = line.matches(".outranks_or_peer(").count() + line.matches("fn outranks_or_peer(").count();
        if total > seen {
            problems.push(format!("{rel}:{}: outranks_or_peer reached other than by `.outranks_or_peer(`", index + 1));
        }
    }
    problems
}

#[test]
fn the_table_checks_catch_a_peer_call_hidden_from_classification() {
    // A helper reaching the peer form listed as Strict.
    let rows = [("api/x.rs", "peer_ok", ".outranks_or_peer(", Strict)];
    assert!(!table_problems(&rows, TOKENS, &[]).is_empty());
    // A peer wrapper whose own callers are not tokens.
    let rows = [("api/x.rs", "peer_ok", ".outranks_or_peer(", Wrapper)];
    assert!(!table_problems(&rows, TOKENS, &["peer_ok"]).is_empty());
    // A Strict caller of a tracked peer wrapper is allowed by the table check...
    let tokens = [".outranks_or_peer(", "peer_ok("];
    let rows = [("api/x.rs", "caller", "peer_ok(", Strict)];
    assert!(table_problems(&rows, &tokens, &["peer_ok"]).is_empty());
    // ...but the peer form itself still may not be Strict, with or without wrappers.
    let rows = [("api/x.rs", "caller", ".outranks_or_peer(", Strict)];
    assert!(!table_problems(&rows, &tokens, &["peer_ok"]).is_empty());
    // A Strict caller must pass a literal None as peer; anything else is reported.
    let ok = ["    if !peer_ok(&s, a, t, None).await {".to_string()];
    assert!(strict_wrapper_call_problems("api/x.rs", "caller", &ok, &["peer_ok"]).is_empty());
    let ok = ["    if !peer_ok(", "        &s, f(a), t,", "        None,", "    ).await {"].map(str::to_string);
    assert!(strict_wrapper_call_problems("api/x.rs", "caller", &ok, &["peer_ok"]).is_empty());
    let bad = ["    if !peer_ok(&s, a, t, action_for(k)).await {".to_string()];
    assert!(!strict_wrapper_call_problems("api/x.rs", "caller", &bad, &["peer_ok"]).is_empty());
    let bad = ["    if !peer_ok(&s, a, t, peer).await { return None) }".to_string()];
    assert!(!strict_wrapper_call_problems("api/x.rs", "caller", &bad, &["peer_ok"]).is_empty());
    let bad = ["    if !peer_ok(&s, None, t, Some(x)).await {".to_string()];
    assert!(!strict_wrapper_call_problems("api/x.rs", "caller", &bad, &["peer_ok"]).is_empty());
    // A Peer-labelled helper called from a fn outside the table hides its caller...
    let mut per_fn: BTreeMap<(&str, &str), Class> = BTreeMap::new();
    per_fn.insert(("api/x.rs", "peer_ok"), Peer("DemoteAdmin"));
    let helper = Source {
        rel: "api/x.rs".to_string(),
        lines: vec![
            "async fn peer_ok(state: &AppState, a: i64, t: i64) -> bool {".to_string(),
            "    state.outranks_or_peer(PeerAction::DemoteAdmin, a, t).await".to_string(),
            "}".to_string(),
        ],
    };
    let ban = Source {
        rel: "socketio/wiring_handlers.rs".to_string(),
        lines: vec![
            "pub async fn handle_admin_ban_user(socket: SocketRef, data: Value, state: &SocketState) {".to_string(),
            "    if !peer_ok(&state.app, caller_id, target_user_id).await {".to_string(),
        ],
    };
    assert!(!untracked_peer_callers(&[helper, ban], &per_fn).is_empty());
    // ...also when it stands below a test, which may call it.
    let mut lines = ["#[tokio::test]", "async fn a_test() {", "    peer_ok(&s, a, t).await;", "}"].map(str::to_string).to_vec();
    let test = |lines: &[String]| Source { rel: "api/x.rs".to_string(), lines: lines.to_vec() };
    assert!(untracked_peer_callers(&[test(&lines)], &per_fn).is_empty());
    lines.extend(["async fn not_a_test() {", "    peer_ok(&s, a, t).await;", "}"].map(str::to_string));
    assert_eq!(untracked_peer_callers(&[test(&lines)], &per_fn).len(), 1);
    // ...while the socket dispatcher and the definition itself are not callers to report.
    let helper = Source {
        rel: "api/x.rs".to_string(),
        lines: vec!["async fn peer_ok(state: &AppState, a: i64, t: i64) -> bool {".to_string()],
    };
    let dispatcher = Source {
        rel: "socketio/wiring.rs".to_string(),
        lines: vec![
            "pub fn create_socket_layer(app: Arc<AppState>) -> SocketIoLayer {".to_string(),
            "    async move { peer_ok(&s, a, t).await }".to_string(),
        ],
    };
    assert!(untracked_peer_callers(&[helper, dispatcher], &per_fn).is_empty());
    // A parameter typed `PeerAction` counts as naming it; a longer identifier does not.
    assert!(names_peer_action("async fn peer_ok(state: &AppState, action: PeerAction, a: i64)"));
    assert!(!names_peer_action("struct StaffPeerActionsInput {"));
    // A UFCS call escapes the token count, so it is reported.
    let lines = ["    AppState::outranks_or_peer(&s, action, a, t).await".to_string()];
    assert!(!hidden_peer_calls("api/x.rs", &lines).is_empty());
    let lines = ["    state.outranks_or_peer(action, a, t).await".to_string()];
    assert!(hidden_peer_calls("api/x.rs", &lines).is_empty());
}

#[test]
fn every_rank_helper_call_is_classified() {
    let sources = sources();
    let mut problems = table_problems(TABLE, TOKENS, PEER_WRAPPERS);
    for source in &sources {
        problems.extend(hidden_peer_calls(&source.rel, &source.lines));
    }
    assert!(problems.is_empty(), "peer-form classification is unsound:\n{}", problems.join("\n"));
    let mut seen: BTreeMap<(String, String, &str, bool), i64> = BTreeMap::new();
    for row in recorded(&sources) {
        *seen.entry(row).or_default() += 1;
    }
    let mut listed: BTreeMap<(String, String, &str, bool), i64> = BTreeMap::new();
    for (rel, name, token, class) in TABLE {
        *listed.entry((rel.to_string(), name.to_string(), *token, *class == Def)).or_default() += 1;
    }
    let mut problems = Vec::new();
    for (key, count) in &seen {
        let want = listed.get(key).copied().unwrap_or(0);
        if *count > want {
            problems.push(format!("unclassified ({} more): {key:?}", count - want));
        }
    }
    for (key, count) in &listed {
        let have = seen.get(key).copied().unwrap_or(0);
        if *count > have {
            problems.push(format!("table row with no matching call ({} more): {key:?}", count - have));
        }
    }
    assert!(problems.is_empty(), "rank-helper classification is out of date:\n{}", problems.join("\n"));

    // Per enclosing fn, every non-definition row carries one class.
    let mut per_fn: BTreeMap<(&str, &str), Class> = BTreeMap::new();
    for (rel, name, token, class) in TABLE {
        if *class == Def {
            continue;
        }
        if let Some(previous) = per_fn.insert((*rel, *name), *class) {
            assert_eq!(previous, *class, "{rel} {name} {token}: one class per fn");
        }
    }

    // (i) A Peer fn names its PeerAction; a Strict fn names none.
    for ((rel, name), class) in &per_fn {
        let text = body_of(&sources, rel, name).join("\n");
        match class {
            Peer(variant) => assert!(
                text.contains(&format!("PeerAction::{variant}")),
                "{rel} {name} is Peer({variant}) but does not mention PeerAction::{variant}"
            ),
            Strict => {
                assert!(!names_peer_action(&text), "{rel} {name} is Strict but mentions PeerAction");
                let body = body_of(&sources, rel, name);
                let calls = strict_wrapper_call_problems(rel, name, &body, PEER_WRAPPERS);
                assert!(calls.is_empty(), "{}", calls.join("\n"));
            }
            Wrapper => {
                // (v) Wrappers outside the state.rs primitives take an explicit peer argument.
                if !(*rel == "state.rs" && STATE_PRIMITIVES.contains(name)) {
                    assert!(PEER_WRAPPERS.contains(name), "{rel} {name} is a Wrapper but not in PEER_WRAPPERS");
                }
            }
            Def => unreachable!(),
        }
    }

    // (viii) A Peer fn is reached only from the dispatcher or another classified Peer/Wrapper fn.
    let callers = untracked_peer_callers(&sources, &per_fn);
    assert!(callers.is_empty(), "{}", callers.join("\n"));
}

#[test]
fn the_switch_reader_is_called_only_from_the_peer_form_and_startup() {
    // (ii)
    let sources = sources();
    let mut found = Vec::new();
    for source in &sources {
        let mut current = String::from("<file>");
        for line in &source.lines {
            if is_comment(line) {
                continue;
            }
            if let Some(name) = fn_name(line) {
                current = name;
            }
            for _ in line.matches("admin_peer_actions_granted(") {
                found.push((source.rel.clone(), current.clone(), line.contains("fn admin_peer_actions_granted(")));
            }
        }
    }
    found.sort();
    let mut expected = vec![
        // Admin › Rules overview shows the switch and decides nothing with it.
        ("api/server_rules.rs".to_string(), "read_rules".to_string(), false),
        ("startup.rs".to_string(), "serve".to_string(), false),
        ("state.rs".to_string(), "admin_peer_actions_granted".to_string(), true),
        ("state.rs".to_string(), "outranks_or_peer".to_string(), false),
    ];
    expected.sort();
    assert_eq!(found, expected);
}

#[test]
fn the_peer_form_never_runs_in_the_payments_admission() {
    // (iii)
    let sources = sources();
    for source in &sources {
        if source.rel.starts_with("api/payments/") {
            assert!(
                !source.lines.iter().any(|line| line.contains("outranks_or_peer")),
                "{} mentions outranks_or_peer",
                source.rel
            );
        }
        for (name, body) in fns(source) {
            let text = body.join("\n");
            if text.contains("may_act_on(") || text.contains("may_lift_block(") {
                assert!(!text.contains("outranks_or_peer"), "{} {name} runs the payments admission", source.rel);
            }
        }
    }
}

#[test]
fn the_strict_rank_primitives_never_read_the_switch() {
    // (iv)
    let sources = sources();
    for name in ["staff_rank", "staff_rank_with_owner", "outranks_with_owner", "outranks"] {
        let text = body_of(&sources, "state.rs", name).join("\n");
        assert!(!text.contains("admin_peer_actions_granted"), "{name} reads the switch");
        assert!(!text.contains("staff_peer"), "{name} reads the switch");
        assert!(!text.contains("outranks_or_peer"), "{name} reaches the peer form");
    }
}

#[test]
fn peer_wrappers_take_an_explicit_peer_argument() {
    // (v)
    let sources = sources();
    for wrapper in PEER_WRAPPERS {
        let mut signatures = Vec::new();
        for source in &sources {
            let mut lines = source.lines.iter();
            while let Some(line) = lines.next() {
                if fn_name(line).as_deref() != Some(*wrapper) {
                    continue;
                }
                let mut signature = line.clone();
                while !signature.contains('{') {
                    match lines.next() {
                        Some(next) => signature.push_str(next),
                        None => break,
                    }
                }
                signatures.push((source.rel.clone(), signature));
            }
        }
        assert!(!signatures.is_empty(), "wrapper {wrapper} exists");
        for (rel, signature) in signatures {
            assert!(signature.contains("peer: Option<"), "{rel} {wrapper} has no `peer: Option<` argument");
        }
    }
}

#[test]
fn only_the_owner_makes_an_admin_and_lifts_a_ban_on_one() {
    let sources = sources();
    // (vi) The grant ceiling: a role at or above the caller's own rank is refused.
    let assign = body_of(&sources, "socketio/wiring_handlers.rs", "handle_assign_role").join("\n");
    assert!(
        assign.contains("if role_rank >= state.app.staff_rank(caller_id).await.unwrap_or(0) {"),
        "handle_assign_role lost its grant ceiling"
    );
    // (vii) Lifting a server ban on an admin is guarded inline as owner-only.
    let unban = body_of(&sources, "socketio/wiring_handlers.rs", "handle_admin_unban_user").join("\n");
    assert!(
        unban.contains("!state.app.is_owner(caller_id).await && state.app.is_admin(target_user_id).await"),
        "handle_admin_unban_user lost its inline owner guard"
    );
}
