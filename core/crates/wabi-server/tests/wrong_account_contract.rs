//! Every route that belongs to staff, admins or the owner, asked by every kind
//! of account below that rank. `authz_default_deny_contract` does the same for a
//! caller with no credential at all.
//!
//! One line per route in `ROUTES`. A new route under one of `FENCED` that is in
//! neither list fails `every_fenced_route_is_listed`.
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use std::collections::{BTreeMap, BTreeSet};

use axum::{body::Body, http::{Method, Request}};
use member_ai_world::*;
use serde_json::Value;
use tower::ServiceExt;
use wabidb::domain::ChannelKind;
use wabidb::engine::wabi_store::WabiStore;

#[derive(Clone, Copy, PartialEq, PartialOrd, Debug)]
enum Rank {
    /// A registered person: guests, bots, members' AIs and banned people are refused.
    Member,
    Moderator,
    Admin,
    Owner,
}
use Rank::*;

type Line = (Rank, &'static str, &'static str, &'static str);

/// Who may ask, method, path as in `docs/audits/authz-routes.json`, and a body
/// the handler accepts, so that the refusal is about the account and nothing else.
const ROUTES: &[Line] = &[
    // Server settings.
    (Admin, "GET", "/admin/policies/{key}", ""),
    (Admin, "POST", "/admin/policies/{key}", r#"{"mode":"invite","allowGuest":false,"allowRegister":false,"emailVerifyRequired":false}"#),
    (Owner, "GET", "/admin/bots-paused/waiting", ""),
    (Admin, "GET", "/admin/compression-config", ""),
    (Admin, "GET", "/admin/compression-metrics", ""),
    (Admin, "POST", "/admin/compression-metrics/reset", "{}"),
    (Admin, "GET", "/admin/jobs/dead-lettered", ""),
    (Admin, "POST", "/admin/jobs/{job_id}/requeue", "{}"),
    (Admin, "GET", "/admin/network-health", ""),
    (Admin, "GET", "/admin/runtime-guardrails", ""),
    (Admin, "GET", "/admin/server-rules", ""),
    (Owner, "POST", "/admin/server-rules/start-again", r#"{"file":"server_center.json"}"#),
    (Admin, "GET", "/admin/service-access", ""),
    (Admin, "GET", "/admin/stats", ""),
    (Admin, "GET", "/admin/uploads", ""),
    // A file nobody is recorded for; the rank rule is in admin_rank_contract.
    (Owner, "POST", "/admin/uploads/revoke", r#"{"filename":"f.png"}"#),
    // Accounts.
    (Admin, "POST", "/admin/users/clear-login-lockout", r#"{"targetUserId":HANA}"#),
    (Owner, "GET", "/admin/users/name-clashes", ""),
    (Owner, "GET", "/admin/users/password-resets", ""),
    (Admin, "POST", "/admin/users/reset-password", r#"{"newPassword":"another-password","targetUserId":HANA}"#),
    (Admin, "POST", "/admin/revoke/user", r#"{"userId":HANA}"#),
    (Owner, "POST", "/admin/revoke/token", r#"{"jti":"j"}"#),
    // Hana is a member, so an admin hears that she is no guest; guest_places_contract has a real one.
    (Admin, "POST", "/admin/guests/{user_id}/end", "{}"),
    (Owner, "GET", "/admin/recovery-codes", ""),
    (Owner, "POST", "/admin/recovery-codes", "{}"),
    // Payments, seen from the admin page.
    (Admin, "GET", "/admin/payments/blocks", ""),
    (Admin, "POST", "/admin/payments/blocks", r#"{"userId":HANA}"#),
    (Admin, "DELETE", "/admin/payments/blocks/{user_id}", ""),
    // Server Center.
    (Admin, "GET", "/server-center/channel-gates", ""),
    (Admin, "PUT", "/server-center/channel-gates/{channel_id}", r#"{"minRole":"mod"}"#),
    (Admin, "GET", "/server-center/announcement-ais/{channel_id}", ""),
    (Admin, "PUT", "/server-center/announcement-ais/{channel_id}", r#"{"add":[BOT]}"#),
    (Admin, "GET", "/server-center/privacy", ""),
    (Admin, "PUT", "/server-center/privacy", r#"{"analyticsMode":"off","defaultRetention":"24h","externalProcessing":"none","privateContentAutomation":false,"reportEvidencePreservation":"explicit_report"}"#),
    (Admin, "GET", "/server-center/safety", ""),
    (Admin, "PUT", "/server-center/safety", r#"{"enabled":true,"rules":[]}"#),
    (Admin, "PUT", "/server-center/rules", r#"{"materialChange":true,"requireAckBeforePosting":false,"text":"t"}"#),
    (Moderator, "GET", "/server-center/raid-mode", ""),
    (Admin, "PUT", "/server-center/raid-mode", r#"{"minutes":5}"#),
    (Moderator, "GET", "/server-center/bans", ""),
    (Admin, "GET", "/server-center/community-roles", ""),
    (Admin, "PUT", "/server-center/community-roles", r#"{"channelRoles":{},"expectedRevision":0,"roles":[]}"#),
    (Admin, "PUT", "/server-center/members/{user_id}/roles", r#"{"roleIds":[]}"#),
    (Moderator, "GET", "/server-center/members/{user_id}/timeouts", ""),
    (Moderator, "POST", "/server-center/members/{user_id}/timeouts/lift", "{}"),
    (Admin, "PUT", "/server-center/reaction-roles/{message_id}", r#"{"channelId":"ROOM","rules":[]}"#),
    (Owner, "POST", "/server-center/owner-setup/done", "{}"),
    // Who has no listed role yet.
    (Admin, "GET", "/server-center/waiting-members", ""),
    (Admin, "PUT", "/server-center/waiting-members", r#"{"on":true}"#),
    // Building a community from a blueprint.
    (Owner, "GET", "/server-center/community-setup", ""),
    (Owner, "POST", "/server-center/community-setup/preview", r#"{"blueprint":{"version":1,"name":"Shop","rooms":[{"key":"news","kind":"text","name":"News","access":{"who":"members"}}]}}"#),
    (Owner, "POST", "/server-center/community-setup/apply", r#"{"digest":"none","blueprint":{"version":1,"name":"Shop","rooms":[{"key":"news","kind":"text","name":"News","access":{"who":"members"}}]}}"#),
    (Owner, "POST", "/server-center/community-setup/resume", "{}"),
    (Owner, "POST", "/server-center/community-setup/abandon", "{}"),
    (Admin, "GET", "/server-center/ai-spaces", ""),
    (Admin, "GET", "/server-center/ai-spaces-changes", ""),
    // The owner can take this from admins; ai_space_mark_contract.
    (Admin, "PUT", "/server-center/ai-spaces/{channel_id}", r#"{"mode":"human"}"#),
    (Owner, "PUT", "/server-center/ai-spaces-default", r#"{"mode":"human"}"#),
    (Owner, "POST", "/server-center/ai-spaces/reset", "{}"),
    (Moderator, "GET", "/server-center/reports", ""),
    (Moderator, "POST", "/server-center/reports/{report_id}/action", r#"{"kind":"lift_server_ban"}"#),
    (Moderator, "POST", "/server-center/reports/{report_id}/comment", r#"{"body":"b"}"#),
    (Moderator, "PUT", "/server-center/reports/{report_id}/status", r#"{"status":"open"}"#),
    (Owner, "DELETE", "/server-center/reports/{report_id}/evidence", ""),
    (Admin, "GET", "/server-center/storage", ""),
    (Owner, "DELETE", "/server-center/storage/{filename}", ""),
    // Helper machines.
    (Admin, "GET", "/nodes", ""),
    (Admin, "GET", "/nodes/media-advertisements", ""),
    (Admin, "GET", "/nodes/pairing-tokens", ""),
    (Admin, "POST", "/nodes/pairing-tokens", r#"{"capabilities":["cpu_worker"],"label":"l"}"#),
    (Admin, "POST", "/nodes/{node_id}/revoke", "{}"),
    (Admin, "GET", "/jobs", ""),
    (Admin, "POST", "/jobs/{job_id}/cancel", "{}"),
    (Admin, "GET", "/media/rooms", ""),
    (Admin, "POST", "/media/rooms/{room_id}/assign", r#"{"nodeId":"x","sfuEndpoint":"wss://elsewhere.invalid"}"#),
    (Owner, "POST", "/media/rooms/{room_id}/close", "{}"),
    // Invitations and bots.
    (Owner, "GET", "/invites", ""),
    (Owner, "POST", "/invites", r#"{"expiresInHours":1}"#),
    (Owner, "DELETE", "/invites/{id}", ""),
    (Owner, "PATCH", "/invites/{id}", r#"{"forever":true}"#),
    (Owner, "POST", "/invites/{id}/link", "{}"),
    (Owner, "POST", "/invites/{id}/remove", "{}"),
    (Owner, "POST", "/bot/create", r#"{"username":"made-by-somebody"}"#),
    (Owner, "POST", "/bot/rotate", r#"{"botUserId":BOT}"#),
    (Owner, "POST", "/bot/disable", r#"{"botUserId":BOT}"#),
    (Owner, "GET", "/bot/list", ""),
    (Owner, "POST", "/bot/channel-access", r#"{"botUserId":BOT,"channelId":"ROOM","allow":true}"#),
    (Owner, "POST", "/bot/project-access", r#"{"botUserId":BOT,"channelId":"PROJECT","allow":true}"#),
    // Rooms, add-ons, private access, boosters, branding.
    (Admin, "POST", "/channels", r#"{"name":"forged","channel_type":"text"}"#),
    (Admin, "PATCH", "/channels/{id}", r#"{"name":"renamed"}"#),
    (Owner, "DELETE", "/channels/{id}", ""),
    (Admin, "PUT", "/channels/{id}/retention", r#"{"retention":"1h"}"#),
    (Admin, "PUT", "/voice-policy/{channel_id}", r#"{"voiceSettings":{"entryMode":"listen_only"}}"#),
    (Admin, "POST", "/addons/{id}/switch", r#"{"enabled":true}"#),
    (Admin, "GET", "/addons/tailcat/audit", ""),
    (Admin, "GET", "/addons/tailcat/status", ""),
    (Admin, "GET", "/boosters/admin", ""),
    (Admin, "PUT", "/boosters/policy", r#"{"enabled":true}"#),
    (Admin, "POST", "/upload", "{}"),
    (Admin, "PUT", "/workspace/capabilities", r#"{"sheets":true,"present":true}"#),
    // Any registered person, and nobody that only looks like one.
    (Member, "GET", "/workspace/conversion", ""),
    (Member, "GET", "/lan/discover", ""),
    (Member, "GET", "/lan/route", ""),
    (Member, "POST", "/addons/tailcat/keys", r#"{"publicKey":"k","label":"l"}"#),
    (Admin, "GET", "/blobs", ""),
    (Owner, "GET", "/ai-connections/server", ""),
    (Owner, "POST", "/ai-connections/{id}/remove", "{}"),
    // Last: this ends the ownership the rest needs.
    (Owner, "POST", "/admin/revoke/all", "{}"),
    (Owner, "POST", "/admin/transfer-ownership", r#"{"userId":HANA}"#),
];

/// Under these a route is staff's unless `NOT_STAFF` says why it is not.
const FENCED: &[&str] = &["/admin/", "/server-center/", "/nodes", "/invites", "/jobs"];
const NOT_STAFF: &[(&str, &str, &str)] = &[
    ("PUT", "/admin/service-access", "needs a revision read before; tests/service_access_contract.rs"),
    ("POST", "/invites/look", "whoever holds the link, before they have an account; tests/invitations_contract.rs"),
    ("POST", "/nodes/join", "a helper with a pairing code"),
    ("POST", "/nodes/{node_id}/heartbeat", "a helper with its own secret"),
    ("POST", "/nodes/{node_id}/media-advertisement", "a helper with its own secret; tests/helper_resource_security_contract.rs"),
    ("POST", "/jobs", "members may hand in some jobs; tests/helper_resource_security_contract.rs"),
    ("POST", "/jobs/claim", "a helper with its own secret"),
    ("POST", "/jobs/{job_id}/result", "a helper with its own secret"),
    ("GET", "/server-center/ai-spaces/{channel_id}", "everybody in a room may see which AIs are in it"),
    ("GET", "/server-center/rules", "everybody reads the rules"),
    ("POST", "/server-center/rules/ack", "everybody accepts the rules for themselves"),
    ("GET", "/server-center/reception", "a new member's own arrival"),
    ("POST", "/server-center/reception/complete", "a new member's own arrival"),
    ("PUT", "/server-center/reception/roles", "roles people may give themselves"),
    ("POST", "/server-center/reports", "everybody may report"),
    ("GET", "/server-center/reports/mine", "a person's own reports"),
    ("GET", "/server-center/role-holders", "who carries a role, in rooms the caller can see"),
    ("POST", "/server-center/ai-accounts/{bot_user_id}/remove-from-room", "a keeper takes their own AI out; tests/member_ai_placement_contract.rs"),
];

struct Caller {
    name: &'static str,
    rank: Option<Rank>,
    credential: String,
    proof: Option<String>,
}

fn fill(w: &World, bot: u64, room: &str, media_room: &str, path: &str) -> String {
    let query = match path { "/lan/route" => "?capability=blob_download&resource_id=b", _ => "" };
    let path = path.split('/').map(|part| match part {
        "{user_id}" => w.hana.to_string(),
        "{room_id}" => media_room.to_owned(),
        "{channel_id}" | "{id}" if path.starts_with("/channels") || path.contains("channel") || path.contains("spaces") || path.starts_with("/voice") => room.to_owned(),
        "{key}" => "auth_policy".into(),
        "{id}" if path.starts_with("/addons") => "steam".into(),
        "{bot_user_id}" => bot.to_string(),
        other if other.starts_with('{') => "none".into(),
        other => other.into(),
    }).collect::<Vec<_>>().join("/");
    path + query
}

async fn upload(w: &World, path: &str, credential: &str) -> (u16, Value) {
    let body = "--B\r\nContent-Disposition: form-data; name=\"file\"; filename=\"f.png\"\r\nContent-Type: image/png\r\n\r\nnot really\r\n--B--\r\n";
    let request = Request::post(path).header("authorization", credential).header("content-type", "multipart/form-data; boundary=B").body(Body::from(body)).unwrap();
    let response = w.app.clone().oneshot(request).await.unwrap();
    (response.status().as_u16(), Value::Null)
}

/// Everything a refused request must leave as it was.
fn stored(w: &World) -> (u64, BTreeMap<String, Vec<u8>>) {
    let mut files = BTreeMap::new();
    for entry in std::fs::read_dir(w.dir.path()).unwrap().chain(std::fs::read_dir(w.dir.path().join("uploads")).into_iter().flatten()) {
        let path = entry.unwrap().path();
        // A log or the count of a bot's own actions is not a setting.
        if path.is_file() && !path.to_string_lossy().ends_with(".jsonl") {
            files.insert(path.to_string_lossy().into_owned(), std::fs::read(&path).unwrap());
        }
    }
    (w.state.wdb.engine().projection_state().applied_commit_seq(), files)
}

#[tokio::test(flavor = "multi_thread")]
async fn no_account_below_the_rank_a_route_belongs_to_gets_in() {
    let w = world().await;
    let room = w.room("lounge", ChannelKind::Voice, &[w.owner, w.admin, w.moderator, w.hana, w.milo]).await;
    let bot = w.bot("helper-bot", &[&room]).await;
    let ai = ai_of(&w, w.hana, "hanas-ai", &[&room]).await;
    // Presentations on, or the conversion routes refuse everybody.
    let (status, answer) = w.call(Method::PUT, "/workspace/capabilities", &w.person(w.owner), serde_json::json!({"sheets": true, "present": true})).await;
    assert_eq!(status, 200, "{answer}");
    let media_room = w.state.media_registry.create_room(room.clone(), 5).await.unwrap().room_id;
    // A guest account, and a guest sign-in that carries a member's, an admin's and the owner's number.
    let guest = w.guest("visitor", &room).await;
    let banned = w.state.wdb.create_user("banned", None, "x").await.unwrap();
    w.join(&room, banned).await;
    let banned_admin = w.state.wdb.create_user("banned-admin", None, "x").await.unwrap();
    role(&w, banned_admin, "Admin").await;
    ban(&w, banned).await;
    ban(&w, banned_admin).await;

    let person = |name, rank, id| Caller { name, rank, credential: w.person(id), proof: Some(stepup(&w, id, 0)) };
    let callers = [
        Caller { name: "guest", rank: None, credential: w.as_guest(guest), proof: Some(stepup(&w, guest, 0)) },
        Caller { name: "guest sign-in with an admin's number", rank: None, credential: w.as_guest(w.admin), proof: Some(stepup(&w, w.admin, 0)) },
        Caller { name: "guest sign-in with the owner's number", rank: None, credential: w.as_guest(w.owner), proof: Some(stepup(&w, w.owner, 0)) },
        Caller { name: "bot", rank: None, credential: bot.key.clone(), proof: None },
        Caller { name: "member's AI", rank: None, credential: ai.key.clone(), proof: None },
        Caller { name: "admin's password proof with a bot key", rank: None, credential: bot.key.clone(), proof: Some(stepup(&w, w.admin, 0)) },
        person("banned member", None, banned),
        person("banned admin", None, banned_admin),
        person("member", Some(Member), w.hana),
        person("moderator", Some(Moderator), w.moderator),
        person("admin", Some(Admin), w.admin),
    ];
    let ask = async |caller: &Caller, (_, method, path, body): &Line| -> (u16, Value) {
        let body = body.replace("HANA", &w.hana.to_string()).replace("BOT", &bot.id.to_string()).replace("ROOM", &room).replace("PROJECT", &w.project);
        let body = if body.is_empty() { Value::Null } else { serde_json::from_str(&body).unwrap() };
        let path = fill(&w, bot.id, &room, &media_room, path);
        if path == "/upload" {
            return upload(&w, &path, &caller.credential).await;
        }
        call(w.app.clone(), Method::from_bytes(method.as_bytes()).unwrap(), &path, &caller.credential, caller.proof.clone(), body).await
    };

    let mut wrong = vec![];
    for caller in &callers {
        let before = stored(&w);
        for line in ROUTES.iter().filter(|line| caller.rank.is_none_or(|rank| rank < line.0)) {
            let (status, answer) = ask(caller, line).await;
            if ![401, 403].contains(&status) {
                wrong.push(format!("{} {} asked by {}: {status} {}", line.1, line.2, caller.name, answer.to_string().chars().take(160).collect::<String>()));
            }
        }
        let after = stored(&w);
        if before != after {
            let changed: Vec<_> = after.1.iter().filter(|(name, bytes)| before.1.get(*name) != Some(*bytes)).map(|(name, _)| name).collect();
            wrong.push(format!("{} changed something: commit {} -> {}, files {changed:?}", caller.name, before.0, after.0));
        }
    }
    // The same requests from the lowest rank that may: not refused for who asks.
    let allowed = |rank| match rank {
        Member => person("member", Some(Member), w.milo),
        Moderator => person("moderator", Some(Moderator), w.moderator),
        Admin => person("admin", Some(Admin), w.admin),
        Owner => person("owner", Some(Owner), w.owner),
    };
    // `revoke/all` would end the sign-ins of the rest; admin_rank_contract has the owner use it.
    for line in ROUTES.iter().filter(|line| line.2 != "/admin/revoke/all") {
        let (status, answer) = ask(&allowed(line.0), line).await;
        if [401, 403, 405, 422].contains(&status) {
            wrong.push(format!("{} {} is listed for {:?}, who got {status} {answer}", line.1, line.2, line.0));
        }
    }
    assert!(wrong.is_empty(), "{} problems:\n{}", wrong.len(), wrong.join("\n"));
}

#[test]
fn every_fenced_route_is_listed() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../docs/audits/authz-routes.json");
    let table: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
    let known: BTreeSet<(&str, &str)> = table["routes"].as_array().unwrap().iter()
        .map(|route| (route["method"].as_str().unwrap(), route["path"].as_str().unwrap())).collect();
    let listed: Vec<(&str, &str)> = ROUTES.iter().map(|line| (line.1, line.2)).chain(NOT_STAFF.iter().map(|line| (line.0, line.1))).collect();
    let unique: BTreeSet<_> = listed.iter().copied().collect();
    assert_eq!(unique.len(), listed.len(), "a route is listed twice");
    let gone: Vec<_> = unique.difference(&known).collect();
    assert!(gone.is_empty(), "listed here, but no route of the server: {gone:?}");
    let missing: Vec<_> = known.iter().filter(|(_, path)| FENCED.iter().any(|start| path.starts_with(start))).filter(|route| !unique.contains(*route)).collect();
    assert!(missing.is_empty(), "say in ROUTES who may use these, or in NOT_STAFF why they are not staff's: {missing:?}");
}

/// Without a converter this route refuses everybody, so the reason is what tells
/// a wrong account from a server that has none.
#[tokio::test]
async fn only_registered_people_get_as_far_as_the_office_converter() {
    let w = world().await;
    let switch = serde_json::json!({"sheets": true, "present": true});
    assert_eq!(w.call(Method::PUT, "/workspace/capabilities", &w.person(w.owner), switch).await.0, 200);
    let (bot, ai) = (w.bot("helper-bot", &[]).await, ai_of(&w, w.hana, "hanas-ai", &[]).await);
    let ask = async |who: &str| {
        let body = serde_json::json!({"extension": "pptx", "data": "AAAA", "consent": true});
        let (status, answer) = w.call(Method::POST, "/workspace/conversion", who, body).await;
        assert_eq!(status, 403, "{answer}");
        answer["error"].as_str().unwrap().to_owned()
    };
    for who in [w.as_guest(w.hana), bot.key.clone(), ai.key.clone()] {
        assert_eq!(ask(&who).await, "A registered account is required to share work");
    }
    assert!(ask(&w.person(w.milo)).await.contains("has not installed Office conversion"));
}
