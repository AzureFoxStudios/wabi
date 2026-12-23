//! Which keys open a live connection, one by one. Only a person's own access
//! token does; a bot never gets in as a person, whatever it presents.
#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
#[path = "fixtures/private_chat_server.rs"]
#[allow(dead_code)]
mod private_chat_server;

use private_chat_server::{Server, Socket};
use wabi_server::{ai_connections::{AiApp, Approval, Connection, Reach}, auth_extractor::{authenticate_access_token, JwtClaims}};

/// A token signed with this server's own secret.
fn signed(s: &Server, user: u64, kind: &str, stepup: bool, secret: &str) -> String {
    let now = chrono::Utc::now().timestamp();
    let claims = JwtClaims {
        sub: user.to_string(), username: format!("user-{user}"), is_guest: user == s.guest, exp: now + 3600, iat: now,
        jti: uuid::Uuid::new_v4().to_string(), stepup, token_type: kind.into(),
    };
    jsonwebtoken::encode(&jsonwebtoken::Header::default(), &claims, &jsonwebtoken::EncodingKey::from_secret(secret.as_bytes())).unwrap()
}

#[tokio::test]
async fn only_a_persons_own_access_token_opens_a_live_connection() {
    let s = Server::start().await;
    let secret = s.state.config.jwt_secret.clone();
    let bot_key = s.bot_key.strip_prefix("Bot ").unwrap().to_owned();
    s.state.ai_connections.insert(Connection {
        id: "app".into(), app: AiApp::Codex, reach: Reach::WholeServer, bot_user_id: s.bot, bot_key: "0".repeat(64),
        origin: "https://wabi.example".into(), created_by: s.owner as i64, created_at: 1,
    }).await.unwrap();
    let app = s.state.ai_connections.open(Approval {
        connection_id: "app".into(), user_id: s.anna as i64, client: "an app".into(), redirect_uri: String::new(),
        challenge: String::new(), approved_at: chrono::Utc::now().timestamp(),
    }).await.unwrap();
    // The account of this person was made a bot later; its old sign-in is still a good token.
    let turned = signed(&s, s.outsider, "access", false, &secret);
    s.state.bot_registry.create(s.outsider).await.unwrap();

    let keys = [
        ("a person's access token", signed(&s, s.anna, "access", false, &secret), true),
        ("a person's token from before kinds were written in it", signed(&s, s.anna, "", false, &secret), true),
        ("a guest's access token", signed(&s, s.guest, "access", false, &secret), true),
        ("no key", String::new(), false),
        ("a person's refresh token", signed(&s, s.anna, "refresh", false, &secret), false),
        ("a proof of the password", signed(&s, s.anna, "access", true, &secret), false),
        ("a token of another kind", signed(&s, s.anna, "lore", false, &secret), false),
        ("a token signed by somebody else", signed(&s, s.anna, "access", false, "another-secret"), false),
        ("a bot key", bot_key.clone(), false),
        ("a bot key as it stands in a request", format!("Bot {bot_key}"), false),
        ("an AI app's access token", app.access.clone(), false),
        ("an AI app's refresh token", app.refresh.clone(), false),
        ("an access token for a bot's account", signed(&s, s.bot, "access", false, &secret), false),
        ("the same without a kind", signed(&s, s.bot, "", false, &secret), false),
        ("the sign-in of an account that became a bot", turned, false),
    ];
    let mut wrong = vec![];
    for (what, key, opens) in keys {
        let (_client, answer) = Socket::knock(&s.app, &key).await;
        if socket_connect::accepted_socket_id(&answer).is_some() != opens {
            wrong.push(format!("{what}: {answer}"));
        }
        if !key.is_empty() {
            assert!(!answer.contains(&key), "{what}: the answer repeats the key");
        }
        // The socket for the state of calls and every ordinary request ask this.
        assert_eq!(authenticate_access_token(&s.state, &key).await.is_ok(), opens, "{what}: over HTTP");
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

#[tokio::test]
async fn a_live_connection_ends_when_its_account_becomes_a_bot() {
    let s = Server::start().await;
    let mut ben = s.socket(s.ben).await;
    s.state.bot_registry.create(s.ben).await.unwrap();
    ben.emit("load-history", serde_json::json!({"channelId": "none", "limit": 1})).await;
    assert_eq!(ben.first(&["auth-revoked", "history-loaded", "history-error"]).await.0, "auth-revoked");
}
