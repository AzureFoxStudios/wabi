//! Authorization and write ordering for extensible JSON whiteboard documents.
//! Only absent legacy fields receive defaults; malformed policies fail closed.
use crate::{
    error::{AppError, Result},
    state::AppState,
};
use serde_json::{json, Value};
use tokio::sync::Mutex;
use wabidb::engine::wabi_store::WabiStore;

pub(crate) const CLOSED_BY_DELETE: &str = "This board is from before you deleted the chat";

/// A bounded set of per-Authority locks orders every channel's board policy read,
/// version check, durable write and publication. Hash collisions only serialize
/// independent boards; untrusted board IDs cannot grow a lock registry.
/// Acquire after membership and credential admission and retain until completion.
pub fn write_gate<'a>(state: &'a AppState, board_id: &str) -> &'a Mutex<()> {
    crate::channel_access::publication_gate(state, &channel_id(board_id))
}

/// The same owning channel controls ordinary boards and derived CAD reviews.
pub(crate) fn channel_id(board_id: &str) -> String {
    if let Some(channel_id) = board_id.strip_prefix("channel:") {
        return channel_id.to_string();
    }
    if let Some(rest) = board_id.strip_prefix("cad-review:") {
        if let Some((channel_id, asset_key)) = rest.split_once(':') {
            let key_valid = !asset_key.is_empty()
                && asset_key.len() <= 64
                && asset_key
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'));
            if !channel_id.is_empty()
                && channel_id.len() <= 128
                && !channel_id.contains(':')
                && key_valid
            {
                return channel_id.to_string();
            }
        }
    }
    board_id.to_string()
}

pub(crate) fn effective_policy(document: &Value) -> Result<Value> {
    if !document.is_object() {
        return Err(AppError::Forbidden("Invalid board policy".into()));
    }
    let policy = match document.get("policy") {
        None => None,
        Some(value) => Some(
            value
                .as_object()
                .ok_or_else(|| AppError::Forbidden("Invalid board policy".into()))?,
        ),
    };
    let field = |name: &str, default: &str, allowed: &[&str]| -> Result<String> {
        match policy.and_then(|policy| policy.get(name)) {
            None => Ok(default.to_string()),
            Some(value) => match value.as_str() {
                Some(value) if allowed.contains(&value) => Ok(value.to_string()),
                _ => Err(AppError::Forbidden("Invalid board policy".into())),
            },
        }
    };
    let draw_roles = match policy.and_then(|policy| policy.get("drawRoles")) {
        None => Vec::<String>::new(),
        Some(value) => {
            let roles = value
                .as_array()
                .ok_or_else(|| AppError::Forbidden("Invalid board policy".into()))?;
            if roles.len() > 64 {
                return Err(AppError::Forbidden("Invalid board policy".into()));
            }
            let mut normalized = Vec::with_capacity(roles.len());
            for role in roles {
                let role = role
                    .as_str()
                    .ok_or_else(|| AppError::Forbidden("Invalid board policy".into()))?
                    .trim()
                    .to_ascii_lowercase();
                if role.is_empty()
                    || role.len() > 32
                    || !role.bytes().all(|byte| {
                        byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-'
                    })
                {
                    return Err(AppError::Forbidden("Invalid board policy".into()));
                }
                normalized.push(role);
            }
            normalized.sort_unstable();
            normalized.dedup();
            normalized
        }
    };
    let draw_role = field(
        "drawRole",
        "participants",
        &["participants", "moderators", "admins", "owner", "custom"],
    )?;
    if draw_role == "custom" && draw_roles.is_empty() {
        return Err(AppError::Forbidden("Invalid board policy".into()));
    }
    Ok(json!({
        "access": field("access", "open", &["open", "desktop_only"] )?,
        "writeAccess": field("writeAccess", "anyone", &["anyone", "desktop"] )?,
        "drawRole": draw_role,
        "drawRoles": draw_roles,
    }))
}

/// A private chat's board is everybody's in it, whatever rule it carries: server
/// rank gives no power in a DM or group (rank rule 6).
pub(crate) async fn in_private_chat(state: &AppState, board_id: &str) -> Result<bool> {
    Ok(state.wdb.get_channel(&channel_id(board_id)).await?
        .is_some_and(|channel| crate::channel_access::is_conversation(channel.channel_kind)))
}

/// A stored board as it is handed out: that of a private chat carries no rule.
pub(crate) async fn without_private_rule(state: &AppState, board_id: &str, mut document: Value) -> Value {
    if document.get("policy").is_some() && matches!(in_private_chat(state, board_id).await, Ok(true)) {
        document["policy"] = json!({ "access": "open", "writeAccess": "anyone", "drawRole": "participants" });
    }
    document
}

/// A path on this server, as it writes one itself: one slash first, no backslash, no control character.
fn is_own_path(address: &str) -> bool {
    address.starts_with('/') && !address[1..].starts_with('/') && !address.contains(|c: char| c == '\\' || c.is_control())
}

/// Does this address look like `/api/whiteboard/boards/<board>/files/<file>`? Rather too often than once too little.
fn names_a_board_file(address: &str) -> bool {
    if address.starts_with("data:") { return false; } // a whole picture, which can be long
    let path: String = address.chars().filter(|c| !c.is_control()).map(|c| if c == '\\' { '/' } else { c }).collect();
    ["/whiteboard/", "/boards/", "/files/"].iter().all(|part| path.contains(part))
}

/// A board's files have the address this server writes for them, in a stored board and in a live change
/// to one. Any other is taken out. No address is parsed for that: only the server's own way to write one
/// counts. Ordinary pictures from the web stay.
pub(crate) fn without_foreign_files(mut thing: Value) -> Value {
    fn clean(thing: &mut Value) {
        match thing {
            Value::Array(list) => list.iter_mut().for_each(clean),
            Value::Object(fields) => {
                // The picture of a paint layer is always a file of the board. Without one it is empty or null.
                let own = |value: &Value| value.is_null() || value.as_str().is_some_and(|address| address.is_empty() || is_own_path(address));
                if fields.get("assetUrl").is_some_and(|value| !own(value)) {
                    for field in ["assetUrl", "assetId", "holds"] {
                        fields.remove(field);
                    }
                }
                // An address is text.
                if fields.get("src").is_some_and(|value| !own(value) && value.as_str().map_or(true, names_a_board_file)) {
                    fields.insert("src".into(), json!(""));
                }
                fields.values_mut().for_each(clean);
            }
            _ => {}
        }
    }
    clean(&mut thing);
    thing
}

pub(crate) fn role_can_draw(role: &str, rank: u8) -> bool {
    match role {
        "participants" => rank >= 1,
        "moderators" => rank >= 2,
        "admins" => rank >= 3,
        "owner" => rank >= 4,
        _ => false,
    }
}

pub(crate) async fn can_draw(state: &AppState, user_id: i64, document: &Value) -> bool {
    // A current owner may repair a malformed stored policy with a valid save.
    if state.is_owner(user_id).await {
        return true;
    }
    let Ok(policy) = effective_policy(document) else {
        return false;
    };
    if policy["drawRole"] == "custom" {
        // A bot holds no custom draw role, whatever role is stored for it.
        let is_bot = user_id > 0 && state.is_bot_user(user_id as u64).await;
        let current_role = if state.is_admin(user_id).await {
            Some("admin".to_string())
        } else {
            match state
                .wdb
                .get_user_role("default-workspace", user_id as u64)
                .await
            {
                Ok(Some(_)) if is_bot => None,
                Ok(Some(role)) => Some(normalize_role_id(&role)),
                Ok(None) => match state.wdb.get_user(user_id as u64).await {
                    Ok(Some(user))
                        if user.is_registered
                            && user.is_active
                            && !user.password_hash.is_empty()
                            && !state.is_bot_user(user_id as u64).await =>
                    {
                        Some("member".to_string())
                    }
                    _ => None,
                },
                Err(_) => None,
            }
        };
        return current_role.is_some_and(|role| {
            policy["drawRoles"].as_array().is_some_and(|roles| {
                selected_role_can_draw(&role, roles)
            })
        });
    }
    let rank = if state.is_admin(user_id).await {
        3
    } else if state.has_role(user_id, "Moderator").await {
        2
    } else if user_id > 0 {
        1
    } else {
        0
    };
    role_can_draw(policy["drawRole"].as_str().unwrap_or(""), rank)
}

fn normalize_role_id(role: &str) -> String {
    match role.trim().to_ascii_lowercase().as_str() {
        "moderator" => "mod".into(),
        role => role.to_string(),
    }
}

fn selected_role_can_draw(current_role: &str, allowed_roles: &[Value]) -> bool {
    let current_role = normalize_role_id(current_role);
    allowed_roles
        .iter()
        .any(|allowed| allowed.as_str() == Some(current_role.as_str()))
}

/// A board that existed when this person deleted the DM stays closed for them.
/// It is one drawing: what is old in it and what is new cannot be told apart.
/// Closed too when the marks cannot be read.
pub(crate) fn closed_by_delete(state: &AppState, user_id: i64, board_id: &str) -> bool {
    !matches!(
        state.conversation_hidden.mark(&channel_id(board_id), user_id),
        Ok(mark) if mark.as_ref().is_none_or(|mark| !mark.closed_boards.contains(board_id))
    )
}

/// The boards of one DM that hold something: a saved document, or an uploaded
/// picture or font. The two spellings of the chat's own board count as one.
pub(crate) async fn boards_in_use(state: &AppState, channel: &str) -> Result<std::collections::BTreeSet<String>> {
    let own = [format!("channel:{channel}"), channel.to_string()];
    let documents = state.wdb.engine().projection_state();
    let mut in_use = state.upload_registry.by_channel(channel).await.iter()
        .any(|file| file.kind == crate::upload_registry::UploadKind::Whiteboard);
    for id in &own {
        in_use = in_use || documents.get("whiteboard_docs", id.as_bytes())?.is_some();
    }
    let mut boards = std::collections::BTreeSet::new();
    if in_use {
        boards.extend(own);
    }
    documents.prefix_scan("whiteboard_docs", format!("cad-review:{channel}:").as_bytes(), |key, _| {
        if let Ok(id) = std::str::from_utf8(key) {
            boards.insert(id.to_owned());
        }
    })?;
    Ok(boards)
}

/// How many drawings of one room can have marks. Each has a board of its own.
const MAX_REVIEWS_IN_A_ROOM: usize = 1_000;
const MANY_REVIEWS: AppError = AppError::TooMuch {
    status: axum::http::StatusCode::BAD_REQUEST,
    code: "too_many_reviews",
    message: "This room already has marks on 1,000 drawings. It cannot keep more",
};

/// Whether a board may be saved with so many bytes. Asked right before the save, behind the
/// board's write gate and after every other check.
pub(crate) async fn admit_save(state: &AppState, user_id: i64, board_id: &str, bytes: usize) -> Result<()> {
    let before = state.wdb.get_whiteboard_doc(board_id).await?.map(|saved| saved.len());
    if before.is_none() && board_id.starts_with("cad-review:") {
        let mut reviews = 0;
        state.wdb.engine().projection_state().prefix_scan(
            "whiteboard_docs",
            format!("cad-review:{}:", channel_id(board_id)).as_bytes(),
            |_, _| reviews += 1,
        );
        if reviews >= MAX_REVIEWS_IN_A_ROOM {
            return Err(MANY_REVIEWS);
        }
    }
    // Every save is written to the disk whole.
    crate::upload_limits::require_room(std::path::Path::new(&state.config.data_dir), bytes as u64).await
        .map_err(|_| crate::upload_limits::NO_ROOM)?;
    crate::writing_limits::admit_growth(state, user_id, bytes.saturating_sub(before.unwrap_or(0))).await
}

/// Accepted writes retain this board's write gate through the whole operation;
/// early upload preflight checks are repeated behind that gate after parsing.
pub(crate) async fn require_write(
    state: &AppState,
    user_id: i64,
    board_id: &str,
    incoming: Option<&Value>,
) -> Result<()> {
    if closed_by_delete(state, user_id, board_id) {
        return Err(AppError::Forbidden(CLOSED_BY_DELETE.into()));
    }
    if user_id > 0 && state.is_bot_user(user_id as u64).await {
        let channel = state.wdb.get_channel(&channel_id(board_id)).await?
            .ok_or_else(|| AppError::Internal("The board's room could not be read".into()))?;
        crate::api::conversation_bots::admit_write(state, user_id, &channel, "board_write").await?;
    }
    let current = match state.wdb.get_whiteboard_doc(board_id).await? {
        Some(raw) => serde_json::from_str::<Value>(&raw)
            .map_err(|_| AppError::Internal("Stored board policy is invalid".into()))?,
        None => json!({}),
    };
    if in_private_chat(state, board_id).await? {
        if let Some(next) = incoming {
            let policy = effective_policy(next)?;
            let unchanged = effective_policy(&current).is_ok_and(|stored| stored == policy);
            if !unchanged && policy != effective_policy(&json!({}))? {
                return Err(AppError::Forbidden(
                    "Everybody in a private chat may draw on its board. That cannot be changed".into(),
                ));
            }
        }
        return Ok(());
    }
    if !can_draw(state, user_id, &current).await {
        return Err(AppError::Forbidden(
            "This board is read-only for your role".into(),
        ));
    }
    if let Some(next) = incoming {
        let policy = effective_policy(next)?;
        if !state.is_owner(user_id).await && effective_policy(&current)? != policy {
            return Err(AppError::Forbidden(
                "Only the server owner can change board permissions".into(),
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_policy_keeps_participant_access() {
        assert_eq!(
            effective_policy(&json!({})).unwrap(),
            effective_policy(&json!({"policy":{"access":"open","writeAccess":"anyone","drawRole":"participants"}})).unwrap()
        );
    }

    #[test]
    fn a_board_names_no_file_on_another_server() {
        const FILE: &str = "/api/whiteboard/boards/channel%3Aa/files/b";
        let own = json!({ "layers": [{ "id": "p", "assetUrl": FILE, "assetId": "b", "holds": ["a#x", "b#y"] }, { "assetUrl": null }, { "assetUrl": "" }],
            "elements": [{ "type": "image", "src": FILE }, { "type": "image", "src": "https://pictures.example/a/whiteboard/cat.png?x=1" }, { "src": null },
                { "type": "image", "src": "data:image/png;base64,AA//" }, { "type": "text", "text": format!("https://other.example{FILE}") }] });
        assert_eq!(without_foreign_files(own.clone()), own);
        for start in ["https://other.example", "http://other.example", "//other.example", "///other.example", "////other.example", "//\\other.example",
            "\\\\other.example", "/\\other.example", "\\/other.example", "/\t/other.example", "/\n\r/other.example", "\t//other.example", " //other.example", "\u{0}//other.example",
            "http:other.example", "https:other.example", "http:/other.example", "https:///other.example", "ht\ntps://other.example", "HTTPS://other.example",
            "https://here.example@other.example", "https://xn--a.example", "https://a%20b.example", "https://[::1]:99", "https://other.example:99999", "https:\\\\other.example"]
        {
            for file in [FILE.to_string(), FILE.replace('/', "\\"), "/api/./whiteboard/x/../boards/a/files/b".into(), FILE.replace("board", "bo\tard")] {
                let foreign = format!("{start}{file}");
                let cleaned = without_foreign_files(json!({ "op": "layer:update", "changes": { "assetUrl": foreign, "assetId": "b", "holds": ["b"], "opacity": 1 },
                    "document": { "elements": [{ "src": foreign, "x": 1 }, { "src": format!("{foreign}?a#b") }] } }));
                assert_eq!(cleaned, json!({ "op": "layer:update", "changes": { "opacity": 1 },
                    "document": { "elements": [{ "src": "", "x": 1 }, { "src": "" }] } }), "{foreign:?}");
            }
        }
        // The picture of a layer is always a file of the board.
        for address in [json!("https://other.example/x.png"), json!("///other.example/x"), json!("https://xn--b.example/x"), json!("x.png"), json!(["//other.example/x"]), json!({}), json!(7)] {
            assert_eq!(without_foreign_files(json!({ "assetUrl": address })), json!({}), "{address}");
        }
        // An address is text.
        for source in [json!([format!("https://other.example{FILE}")]), json!([[format!("//other.example{FILE}")]]), json!({ "src": 1 }), json!(7), json!(true)] {
            assert_eq!(without_foreign_files(json!({ "src": source })), json!({ "src": "" }), "{source}");
        }
    }

    #[test]
    fn role_restrictions_fail_closed_and_follow_server_rank() {
        for (policy, minimum) in [
            ("participants", 1),
            ("moderators", 2),
            ("admins", 3),
            ("owner", 4),
        ] {
            for rank in 0..=4 {
                assert_eq!(role_can_draw(policy, rank), rank >= minimum);
            }
        }
        assert!(!role_can_draw("typo", 4));
    }

    #[test]
    fn selected_role_policies_are_normalized_and_bounded() {
        let policy = effective_policy(&json!({"policy":{
            "drawRole":"custom",
            "drawRoles":["Artist", "developer", "artist", "mod"]
        }}))
        .unwrap();
        assert_eq!(policy["drawRoles"], json!(["artist", "developer", "mod"]));
        assert_eq!(normalize_role_id("Moderator"), "mod");
        assert_eq!(normalize_role_id("Developer"), "developer");
        assert!(selected_role_can_draw(
            "Moderator",
            &[json!("mod"), json!("artist")]
        ));
        assert!(!selected_role_can_draw(
            "Moderator",
            &[json!("moderator")]
        ));

        for malformed in [
            json!("artist"),
            json!([null]),
            json!(["bad role"]),
            json!(vec!["role"; 65]),
        ] {
            assert!(effective_policy(&json!({
                "policy":{"drawRole":"custom","drawRoles":malformed}
            }))
            .is_err());
        }
        assert!(effective_policy(&json!({
            "policy":{"drawRole":"custom","drawRoles":[]}
        }))
        .is_err());
    }

    #[test]
    fn present_malformed_policy_is_never_a_legacy_default() {
        for malformed in [Value::Null, json!([]), json!(42), json!("participants")] {
            assert!(effective_policy(&json!({"policy":malformed})).is_err());
        }
        // A scalar policy is invalid, but "participants" is a valid drawRole.
        // Exercise malformed field values independently from the policy shape.
        for malformed in [Value::Null, json!([]), json!(42), json!("invalid-policy")] {
            for name in ["access", "writeAccess", "drawRole"] {
                let mut document = json!({"policy":{}});
                document["policy"][name] = malformed.clone();
                assert!(effective_policy(&document).is_err(), "{document}");
            }
        }
    }
}
