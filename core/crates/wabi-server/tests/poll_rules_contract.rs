//! What the server refuses about a poll, whatever app asks: votes after the end, and new
//! answers under votes that are there. What counts as what is in `rule-examples.json`, which
//! the page reads too (api/ai_polls.rs); here it is only whether the server asks.
use serde_json::{json, Value};
use std::time::Duration;
use wabi_server::channel_access::message_turn;
use wabidb::{domain::{ChannelKind, MemberRole}, engine::wabi_store::WabiStore};

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
use private_chat_server::{Server, Socket};

const ONE: &str = "0031-FE0F-20E3";
const TWO: &str = "0032-FE0F-20E3";
const FIVE: &str = "0035-FE0F-20E3";
const THUMB: &str = "1F44D";
const OPEN: &str = "ends: 2099-01-04T20:00Z";
const OVER: &str = "ends: 2026-01-04T20:00Z";

fn poll(question: &str, answers: [&str; 2], end: &str) -> String {
    format!("Hey:\n```poll\n{question}\n- {}\n- {}\none answer\n{end}\n```", answers[0], answers[1])
}
fn dinner(end: &str) -> String { poll("What do we eat?", ["Soup", "Bread"], end) }

/// Anna writes, Ben votes. A `live` room keeps nothing.
struct Hall { s: Server, room: String, anna: Socket, ben: Socket }

impl Hall {
    async fn open(live: bool) -> Self {
        let s = Server::start().await;
        let room = s.state.wdb.create_channel("hall", ChannelKind::Text, s.owner, false).await.unwrap();
        for person in [s.anna, s.ben] {
            s.state.wdb.add_channel_member(&room, person, MemberRole::Member).await.unwrap();
        }
        if live { s.state.channel_auto_delete_label.write().await.insert(room.clone(), "live".into()); }
        let (mut anna, mut ben) = (s.socket(s.anna).await, s.socket(s.ben).await);
        for person in [&mut anna, &mut ben] { person.ask("join-channel", json!(room), &["channel-messages"]).await; }
        Self { s, room, anna, ben }
    }
    async fn say(&mut self, text: &str) -> String {
        let message = json!({"channelId": self.room, "clientMessageId": uuid::Uuid::new_v4(), "text": text});
        let (answer, told) = self.anna.ask("message", message, &["message-accepted", "message-error"]).await;
        assert_eq!(answer, "message-accepted", "{told}");
        self.ben.drain().await;
        told["messageId"].as_str().unwrap().to_owned()
    }
    fn reaction(&self, message: &str, emoji: &str) -> Value { json!({"channelId": self.room, "messageId": message, "emojiId": emoji}) }
    /// What became of it: `Ok`, or the code and the words of the refusal.
    async fn reacts(&mut self, way: &str, message: &str, emoji: &str) -> Result<(), Value> {
        let data = self.reaction(message, emoji);
        let done = if way == "add-emoji-reaction" { "emoji-reaction-added" } else { "emoji-reaction-removed" };
        let (answer, told) = self.ben.ask(way, data, &[done, "reaction-error"]).await;
        assert_eq!(told["messageId"], message);
        self.ben.drain().await;
        if answer == done { Ok(()) } else { Err(json!([told["code"], told["error"]])) }
    }
    async fn edits(&mut self, message: &str, text: &str) -> Result<(), Value> {
        let edit = json!({"channelId": self.room, "messageId": message, "newText": text});
        edited(&mut self.anna, edit).await
    }
    /// The signs under it, as the store has them.
    async fn signs(&self, message: &str) -> Vec<String> {
        let mut signs: Vec<String> = self.s.state.wdb.list_reactions(message).await.unwrap().into_iter().map(|one| one.emote).collect();
        signs.sort();
        signs
    }
    async fn text(&mut self, message: &str) -> String {
        let (_, opened) = self.ben.ask("join-channel", json!(self.room), &["channel-messages"]).await;
        let messages = opened["messages"].as_array().unwrap();
        messages.iter().find(|one| one["id"] == message).unwrap_or_else(|| panic!("{message} is not in {opened}"))["text"].as_str().unwrap().to_owned()
    }
}
async fn edited(who: &mut Socket, edit: Value) -> Result<(), Value> {
    let (answer, told) = who.ask("edit-message", edit, &["message-edited", "edit-error"]).await;
    who.drain().await;
    if answer == "message-edited" { Ok(()) } else { Err(told["code"].clone()) }
}

#[tokio::test]
async fn after_the_end_no_vote_comes_or_goes() {
    let mut hall = Hall::open(false).await;
    let message = hall.say(&dinner(OPEN)).await;
    hall.reacts("add-emoji-reaction", &message, TWO).await.unwrap();
    hall.reacts("remove-emoji-reaction", &message, TWO).await.unwrap();
    hall.reacts("add-emoji-reaction", &message, ONE).await.unwrap();
    // Its maker ends it, votes or not.
    hall.edits(&message, &dinner(OVER)).await.unwrap();

    let over = json!(["poll_over", "This poll has ended, so votes can't change any more."]);
    assert_eq!(hall.reacts("add-emoji-reaction", &message, TWO).await, Err(over.clone()));
    assert_eq!(hall.reacts("remove-emoji-reaction", &message, ONE).await, Err(over));
    assert_eq!(hall.signs(&message).await, [ONE]);
    // What is no vote goes on as on any message: a thumb, and a number that is no answer.
    for emoji in [THUMB, FIVE] {
        hall.reacts("add-emoji-reaction", &message, emoji).await.unwrap();
        hall.reacts("remove-emoji-reaction", &message, emoji).await.unwrap();
    }
    let words = hall.say("Soup or bread?").await;
    hall.reacts("add-emoji-reaction", &words, ONE).await.unwrap();
}

#[tokio::test]
async fn once_somebody_has_voted_nobody_changes_the_answers() {
    let mut hall = Hall::open(false).await;
    let stew = poll("What do we eat?", ["Stew", "Bread"], OPEN);
    let message = hall.say(&dinner(OPEN)).await;
    // Nobody has voted: a thumb is no vote.
    hall.reacts("add-emoji-reaction", &message, THUMB).await.unwrap();
    hall.edits(&message, &stew).await.unwrap();
    hall.edits(&message, &dinner(OPEN)).await.unwrap();

    hall.reacts("add-emoji-reaction", &message, ONE).await.unwrap();
    for next in [&stew, &poll("What do we eat?", ["Bread", "Soup"], OPEN), &dinner("several answers").replace("one answer\n", ""), "Never mind"] {
        assert_eq!(hall.edits(&message, next).await, Err(json!("poll_locked")), "{next}");
    }
    assert_eq!(hall.text(&message).await, dinner(OPEN));
    let other_question = poll("What do we cook?", ["Soup", "Bread"], "");
    hall.edits(&message, &other_question).await.unwrap();
    assert_eq!(hall.text(&message).await, other_question);

    // Numbers that were there before are no votes for a poll that comes later.
    let words = hall.say("Soup or bread?").await;
    hall.reacts("add-emoji-reaction", &words, ONE).await.unwrap();
    assert_eq!(hall.edits(&words, &dinner(OPEN)).await, Err(json!("poll_votes_there")));
    hall.edits(&words, "Soup, bread or cake?").await.unwrap();

    // The vote is taken back: the answers are free again.
    hall.reacts("remove-emoji-reaction", &message, ONE).await.unwrap();
    hall.edits(&message, &stew).await.unwrap();
}

/// Such a room takes no reaction, a vote as little as a thumb, and its answers can always change.
#[tokio::test]
async fn a_room_that_keeps_nothing_has_no_votes_and_locks_nothing() {
    let mut hall = Hall::open(true).await;
    let message = hall.say(&dinner(OPEN)).await;
    for emoji in [ONE, THUMB] {
        assert_eq!(hall.reacts("add-emoji-reaction", &message, emoji).await, Err(json!([null, "Failed to add reaction"])));
    }
    hall.edits(&message, &poll("What do we eat?", ["Stew", "Bread"], OPEN)).await.unwrap();
}

#[tokio::test]
async fn staff_change_no_answers_under_votes_either_but_delete_the_poll() {
    let mut hall = Hall::open(false).await;
    let message = hall.say(&dinner(OPEN)).await;
    hall.reacts("add-emoji-reaction", &message, ONE).await.unwrap();
    let mut admin = hall.s.socket(hall.s.admin).await;
    admin.ask("join-channel", json!(hall.room), &["channel-messages"]).await;
    let edit = |text: &str| json!({"channelId": hall.room, "messageId": message, "newText": text});
    assert_eq!(edited(&mut admin, edit(&poll("What do we eat?", ["Stew", "Bread"], OPEN))).await, Err(json!("poll_locked")));
    edited(&mut admin, edit(&dinner(OVER))).await.unwrap();
    let gone = json!({"channelId": hall.room, "messageId": message});
    assert_eq!(admin.ask("delete-message", gone, &["message-deleted", "delete-error"]).await.0, "message-deleted");
}

/// An edit keeps its turn in the room until everybody was told. So does a vote, or it could
/// slip in between the look at the votes and the new answers. No other reaction waits for that.
#[tokio::test]
async fn a_vote_waits_for_its_turn_and_reads_the_poll_after_it() {
    let mut hall = Hall::open(false).await;
    let message = hall.say(&dinner(OPEN)).await;
    let words = hall.say("Soup or bread?").await;
    let state = hall.s.state.clone();
    let turn = message_turn(&state, &hall.room).await;
    hall.ben.emit("add-emoji-reaction", hall.reaction(&message, TWO)).await;
    hall.reacts("add-emoji-reaction", &message, THUMB).await.unwrap();
    hall.reacts("add-emoji-reaction", &words, ONE).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(hall.signs(&message).await, [THUMB]);
    // Meanwhile whoever has the turn ends the poll.
    state.wdb.edit_message(&message, hall.s.anna, &dinner(OVER)).await.unwrap();
    drop(turn);
    let (_, refused) = hall.ben.first(&["reaction-error"]).await;
    assert_eq!((&refused["messageId"], &refused["code"]), (&json!(message), &json!("poll_over")));
    assert_eq!(hall.signs(&message).await, [THUMB]);
}
