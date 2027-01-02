// Looking for words in a whole room: `load-history` with `find`. The server looks through what
// is stored and answers with the messages that have them, so an app needs no more than those.
// Nothing is indexed, and neither the words nor the answer are kept. Text that only the devices
// of a private chat can read never fits. The app does not ask about private chats at all: what
// somebody looks for in one stays on their device (`roomSearch.ts`). An answer without `found`
// is a page from a server before this.
//
// What counts as found is the same here and in the app: `searchFilter.ts`.

/// How long one answer looks. A room with very many messages takes several: the app asks on.
const SEARCH_LOOKS: Duration = Duration::from_millis(200);
/// As long as a search looks, it has one of the connections that read the database. Half of them
/// are always left for everybody else.
static SEARCHES: LazyLock<tokio::sync::Semaphore> = LazyLock::new(|| tokio::sync::Semaphore::new(ProjectionState::most_readers() / 2));
/// How long a search waits for the ones before it. An app gives up after 20 seconds.
const SEARCH_WAITS: Duration = Duration::from_secs(5);
const MOST_SEARCH_TEXT: usize = 2_000;
const IMAGES: &[&str] = &[".jpg", ".jpeg", ".png", ".gif", ".webp"];
const VIDEOS: &[&str] = &[".mp4", ".webm", ".mov"];

/// What somebody looks for, in small letters.
struct Wanted {
    text: String,
    /// The name of who wrote it.
    by: Option<String>,
    /// One of these is enough.
    has: Vec<String>,
}

impl Wanted {
    /// `None`: nothing to look for, or too much.
    fn of(find: &Value) -> Option<Self> {
        let small = |value: &Value| value.as_str().map(str::to_lowercase).filter(|text| !text.trim().is_empty());
        let has = find["has"].as_array().map_or(&[][..], Vec::as_slice);
        let wanted = Self { text: small(&find["text"]).unwrap_or_default(), by: small(&find["by"]), has: has.iter().filter_map(small).collect() };
        let long = wanted.text.len() + wanted.by.as_ref().map_or(0, String::len) + wanted.has.iter().map(String::len).sum::<usize>();
        let nothing = wanted.text.is_empty() && wanted.by.is_none() && wanted.has.is_empty();
        (!nothing && long <= MOST_SEARCH_TEXT && has.len() <= 20).then_some(wanted)
    }

    /// Whether a message has one of the things that are wanted.
    fn has_one(&self, message: &wabidb::domain::Message) -> bool {
        let file = |ends: &[&str]| message.message_type == "file" && message.files.iter().any(|file| {
            let url = file.file_url.to_ascii_lowercase();
            ends.iter().any(|end| url.ends_with(end))
        });
        self.has.is_empty() || self.has.iter().any(|kind| match kind.as_str() {
            "image" => file(IMAGES),
            "video" => file(VIDEOS),
            "file" | "gif" => message.message_type == *kind,
            "link" => {
                let text = message.content.to_ascii_lowercase();
                text.contains("http://") || text.contains("https://")
            }
            _ => false,
        })
    }
}

/// Who asks, as long as the value is held, and from when on this room is theirs to read.
async fn reader_of_room(socket: &SocketRef, state: &SioState, channel_id: &str) -> Result<(SocketIdentity, Option<i64>), (&'static str, &'static str)> {
    let identity = resolve_identity(socket, state).await.ok_or(("denied", "authentication required"))?;
    if !can_access_channel(state, identity.user_id, channel_id).await {
        return Err(("denied", "access denied"));
    }
    match dm_cutoff(state, identity.user_id, channel_id).await {
        Ok(cutoff) => Ok((identity, cutoff)),
        Err(error) => {
            warn!("search failed in {channel_id}: {error}");
            Err(("failed", "History could not be loaded"))
        }
    }
}

/// Look through a part of a room, which goes on below the place that comes with what was found.
async fn look_through(state: &SioState, channel_id: &str, wanted: Wanted, below: Option<i64>, limit: usize, since: Option<i64>) -> crate::error::Result<(Vec<wabidb::domain::Message>, Option<i64>)> {
    // Nothing that is stored is shown in a live room.
    if state.app.wdb.room_is_live(channel_id)? {
        return Ok(Default::default());
    }
    let author = match &wanted.by {
        Some(name) => match state.app.wdb.get_user_by_username(name).await? {
            Some(user) => Some(user.user_id),
            None => return Ok(Default::default()),
        },
        None => None,
    };
    let (wdb, room) = (state.app.wdb.clone(), channel_id.to_owned());
    let looking = move || {
        let everything = wanted.text.is_empty() && wanted.has.is_empty();
        let may = |by: u64, text: &str| {
            author.is_none_or(|author| author == by)
                && (everything || (!crate::api::e2ee::is_ciphertext(text) && text.to_lowercase().contains(&wanted.text)))
        };
        let part = SearchPart { below, messages: limit, bytes: PAGE_BYTES, over: Instant::now() + SEARCH_LOOKS, since };
        let take = |message| Some(wabidb::domain::Message::from(message)).filter(|message| wanted.has_one(message));
        let searched = MessagesProjection::search(wdb.engine().projection_state(), &room, part, may, take)?;
        Ok((searched.found, searched.below))
    };
    tokio::task::spawn_blocking(looking).await.map_err(|error| crate::error::AppError::Internal(error.to_string()))?
}

/// Answer with the messages of a room that fit, the newest ones first asked for.
async fn on_find_in_room(socket: SocketRef, req: Value, state: SioState) {
    let Some(channel_id) = req.get("channelId").and_then(Value::as_str).map(str::to_owned) else { return };
    let refuse = |(code, error): (&str, &str)| {
        let _ = socket.emit("history-error", &json!({ "channelId": &channel_id, "requestId": req.get("requestId"), "code": code, "error": error }));
    };
    let failed = |error: crate::error::AppError| {
        warn!("search failed in {channel_id}: {error}");
        refuse(("failed", "History could not be loaded"));
    };
    let Some(wanted) = Wanted::of(&req["find"]) else { return refuse(("failed", "Nothing to search for, or too much")) };
    let limit = req.get("limit").and_then(Value::as_u64).unwrap_or(50).clamp(1, 100) as usize;
    // Asked before, so that nobody else costs anything, and again for the answer: a change of who
    // may read the room does not wait for a search.
    let since = match reader_of_room(&socket, &state, &channel_id).await {
        Ok((_, since)) => since,
        Err(why) => return refuse(why),
    };
    let looked = {
        let Ok(Ok(_turn)) = tokio::time::timeout(SEARCH_WAITS, SEARCHES.acquire()).await else {
            return refuse(("failed", "Too many searches at once. Try again in a moment."));
        };
        let began = Instant::now();
        let looked = look_through(&state, &channel_id, wanted, req["find"]["below"].as_i64(), limit, since).await;
        worked(&socket, began.elapsed());
        looked
    };
    let (found, below) = match looked {
        Ok(looked) => looked,
        Err(error) => return failed(error),
    };
    let _membership = state.app.membership_gate.clone().read_owned().await;
    let (_reader, cutoff) = match reader_of_room(&socket, &state, &channel_id).await {
        Ok(reader) => reader,
        Err(why) => return refuse(why),
    };
    // Read once more: meanwhile one may have been deleted, or changed.
    let as_it_is = |message: wabidb::domain::Message| {
        MessagesProjection::get_message(state.app.wdb.engine().projection_state(), &channel_id, &message.message_id).transpose()
    };
    let mut found: Vec<wabidb::domain::Message> = match found.into_iter().rev().filter_map(as_it_is).map(|read| read.map(Into::into)).collect::<Result<_, _>>() {
        Ok(found) => found,
        Err(error) => return failed(error.into()),
    };
    found.retain(|message| !message.is_deleted && !crate::ai_spaces::is_hidden(cutoff, message.created_at_micros));
    let mut messages = stored_views(&state, found).await;
    if let Err(error) = crate::message_content::hide_quotes(&state.app, cutoff, &channel_id, &mut messages).await {
        return failed(error);
    }
    attach_reactions(&state, &socket, &mut messages).await;
    answered(&socket, &messages);
    let _ = socket.emit("history-loaded", &json!({
        "channelId": &channel_id, "messages": messages, "hasMore": below.is_some(), "requestId": req.get("requestId"),
        "found": { "below": below },
    }));
}
