//! What the review of 23 December 2026 left open
//! (docs/plans/2026-12-23-whole-branch-review.md, "Open" and "Suspected").
//! Made-up accounts on throwaway servers.
#[path = "fixtures/member_ai_world.rs"]
mod member_ai_world;

use axum::http::Method;
use member_ai_world::*;
use serde_json::{json, Value};
use wabidb::engine::wabi_store::WabiStore;

// ── Handing over a server ───────────────────────────────────────────────────

async fn invitation(w: &World, who: u64) -> Value {
    let (status, made) = w.call(Method::POST, "/invites", &w.person(who), json!({"expiresInHours": 24})).await;
    assert_eq!(status, 200, "{made}");
    made["token"].clone()
}

async fn register(w: &World, name: &str, invite: &Value) -> (u16, Value) {
    let body = json!({"username": name, "password": "Local-fixture-only-3200!", "inviteToken": invite});
    let from = axum::extract::ConnectInfo(std::net::SocketAddr::from(([127, 0, 0, 1], 3001)));
    call(w.app.clone().layer(axum::Extension(from)), Method::POST, "/auth/register", "", None, body).await
}

async fn helper_code(w: &World, who: u64, power: &str) -> Value {
    let (status, made) = w.call(Method::POST, "/nodes/pairing-tokens", &w.person(who), json!({"label": "x", "capabilities": [power], "ttlSeconds": 900})).await;
    assert_eq!(status, 200, "{made}");
    made["token"].clone()
}

async fn join_with(w: &World, code: &Value) -> (u16, Value) {
    w.call(Method::POST, "/nodes/join", "", json!({"token": code, "displayName": "box", "publicKey": "k", "reachability": "outbound_only"})).await
}

async fn hand_over(w: &World, from: u64, to: u64) {
    let (status, answer) = post(w, &w.person(from), "/admin/transfer-ownership", Some(stepup(w, from, 0)), json!({"userId": to})).await;
    assert_eq!(status, 200, "{answer}");
}

async fn invite_only(w: &World) {
    let policy = json!({"mode": "invite", "allowGuest": false, "allowRegister": true, "emailVerifyRequired": false});
    assert_eq!(w.proven(Method::POST, "/admin/policies/auth_policy", policy).await.0, 200);
}

#[tokio::test]
async fn invitations_and_helper_codes_end_with_the_handover() {
    let w = world().await;
    invite_only(&w).await;
    let (used, kept) = (invitation(&w, w.owner).await, invitation(&w, w.owner).await);
    assert_eq!(register(&w, "came_before", &used).await.0, 200);
    let machine = helper_code(&w, w.owner, "blob_cache").await;
    let (status, inside) = join_with(&w, &machine).await;
    assert_eq!(status, 200);
    let mut codes = vec![];
    for power in ["media_relay", "blob_cache", "cpu_worker", "anchor"] {
        codes.push(helper_code(&w, w.owner, power).await);
    }
    let admins = helper_code(&w, w.admin, "blob_cache").await;
    // The former owner stays an admin.
    role(&w, w.owner, "Admin").await;
    hand_over(&w, w.owner, w.hana).await;

    assert_eq!(register(&w, "came_after", &kept).await.0, 403, "an invitation of the former owner still lets people in");
    for code in &codes {
        let (status, answer) = join_with(&w, code).await;
        assert_ne!(status, 200, "a code of the former owner still lets a machine in: {answer}");
    }
    assert_eq!(join_with(&w, &admins).await.0, 200, "another admin's code goes on");
    // Who and what is in stays in.
    let beat = axum::http::Request::builder().method("POST").uri(format!("/nodes/{}/heartbeat", inside["node"]["nodeId"].as_str().unwrap()))
        .header("x-wabi-node-secret", inside["nodeSecret"].as_str().unwrap()).header("content-type", "application/json").body(axum::body::Body::from("{}")).unwrap();
    assert_eq!(tower::ServiceExt::oneshot(w.app.clone(), beat).await.unwrap().status(), 200);
    assert!(w.state.wdb.get_user_by_username("came_before").await.unwrap().unwrap().is_active);
    // An admin may make such codes, so this one makes a new one.
    let bearer = later(&w, w.owner).await;
    let (status, made) = w.call(Method::POST, "/nodes/pairing-tokens", &bearer, json!({"label": "x", "capabilities": ["blob_cache"], "ttlSeconds": 900})).await;
    assert_eq!(status, 200, "{made}");
    assert_eq!(join_with(&w, &made["token"]).await.0, 200);
    let fresh = invitation(&w, w.hana).await;
    // Back again: what ended does not come back to life.
    hand_over(&w, w.hana, w.owner).await;
    assert_eq!(register(&w, "came_back", &kept).await.0, 403);
    assert_eq!(register(&w, "came_back", &fresh).await.0, 403);
    for code in &codes {
        assert_ne!(join_with(&w, code).await.0, 200);
    }
}

/// A sign-in made after the handover ended this person's earlier ones.
async fn later(w: &World, id: u64) -> String {
    tokio::time::sleep(std::time::Duration::from_millis(2100)).await;
    w.person(id)
}

/// The other two ways to another owner: the operator's command and a recovery code.
#[tokio::test]
async fn they_end_with_an_operator_reset_and_a_recovery_too() {
    for recovery in [false, true] {
        let w = world().await;
        invite_only(&w).await;
        // Hana owned the server once and kept a recovery code through an operator's reset.
        assert!(w.state.set_owner_durably(w.hana as i64, None).await.unwrap());
        let codes = w.state.generate_recovery_codes(w.hana as i64, 1).await.unwrap();
        assert!(w.state.set_owner_durably(w.owner as i64, None).await.unwrap());
        let bot = w.bot("greeter", &[]).await;
        let kept = invitation(&w, w.owner).await;
        let code = helper_code(&w, w.owner, "blob_cache").await;
        role(&w, w.owner, "Admin").await;
        if recovery {
            assert!(w.state.recover_owner_with_code(&codes[0], w.hana as i64).await.unwrap());
        } else {
            assert!(w.state.set_owner_durably(w.hana as i64, None).await.unwrap());
        }
        assert_eq!(register(&w, "came_after", &kept).await.0, 403, "recovery: {recovery}");
        assert_ne!(join_with(&w, &code).await.0, 200, "recovery: {recovery}");
        let hana = later(&w, w.hana).await;
        assert_eq!(keys_to_renew(&w, &hana).await, [bot.id], "recovery: {recovery}");
    }
}

async fn keys_to_renew(w: &World, who: &str) -> Vec<u64> {
    let (status, answer) = w.call(Method::GET, "/bot/keys-after-handover", who, Value::Null).await;
    assert_eq!(status, 200, "{answer}");
    answer["bots"].as_array().unwrap().iter().map(|bot| bot["botUserId"].as_u64().unwrap()).collect()
}

#[tokio::test]
async fn the_new_owner_is_told_which_bot_keys_the_former_owner_may_still_have() {
    let w = world().await;
    let (first, second, off) = (w.bot("greeter", &[]).await, w.bot("weather", &[]).await, w.bot("sleeper", &[]).await);
    w.state.bot_registry.disable(off.id).await.unwrap();
    ai_of(&w, w.milo, "milos_helper", &[]).await;
    ai_of(&w, w.owner, "owners_helper", &[]).await;
    assert!(keys_to_renew(&w, &w.person(w.owner)).await.is_empty(), "nothing was handed over");
    hand_over(&w, w.owner, w.hana).await;
    let hana = w.person(w.hana);
    // The bots go on, with the key the former owner may have.
    assert_eq!(w.call(Method::GET, "/bot/rooms", &first.key, Value::Null).await.0, 200);
    let mut waiting = keys_to_renew(&w, &hana).await;
    waiting.sort();
    assert_eq!(waiting, [first.id, second.id], "a bot that is off and the AIs of members are not in it");
    for other in [w.admin, w.owner, w.milo] {
        let bearer = if other == w.owner { later(&w, other).await } else { w.person(other) };
        assert_eq!(w.call(Method::GET, "/bot/keys-after-handover", &bearer, Value::Null).await.0, 403);
        assert_eq!(w.call(Method::POST, "/bot/keys-after-handover/known", &bearer, json!({})).await.0, 403);
    }
    let (status, made) = post(&w, &hana, "/bot/rotate", Some(stepup(&w, w.hana, 0)), json!({"botUserId": first.id})).await;
    assert_eq!(status, 200);
    assert!(made["botToken"].is_string());
    assert_eq!(w.call(Method::GET, "/bot/rooms", &first.key, Value::Null).await.0, 401, "the old key");
    assert_eq!(keys_to_renew(&w, &hana).await, [second.id]);
    let hana_id = w.hana;
    let mut w = w.restart().await;
    *w.state.owner_user_id.write().await = Some(hana_id as i64);
    w.owner = hana_id;
    assert_eq!(keys_to_renew(&w, &hana).await, [second.id], "a restart forgets nothing");
    assert_eq!(w.call(Method::POST, "/bot/keys-after-handover/known", &hana, json!({})).await.0, 200);
    assert!(keys_to_renew(&w, &hana).await.is_empty());
    assert_eq!(w.call(Method::GET, "/bot/rooms", &second.key, Value::Null).await.0, 200, "\"I know\" switches nothing off");
    // The next handover asks again.
    hand_over(&w, w.owner, w.milo).await;
    assert_eq!(keys_to_renew(&w, &w.person(w.milo)).await.len(), 2);
}
