//! What the database does on this disk: changes saved in a second, one after the
//! other and from many people at once, and the reads that happen all the time.
//!
//!     cargo bench -p wabidb

use criterion::{criterion_group, criterion_main, Criterion, Throughput};
use std::hint::black_box;
use std::sync::Arc;
use tokio::runtime::Runtime;
use wabidb::command::{CommandCommit, EventToWrite};
use wabidb::engine::{WabiDbConfig, WabiDbEngine};
use wabidb::projections::channel_members::{self, ChannelMemberRecord, ChannelMembersProjection};
use wabidb::projections::message_lookup;
use wabidb::projections::messages::{self, MessageRecord, MessagesProjection};

const ROOMS: usize = 100;
const MESSAGES: usize = 100_000;
/// All of them are in the first room.
const PEOPLE: u64 = 10_000;

struct Server {
    runtime: Runtime,
    engine: Arc<WabiDbEngine>,
    _folder: tempfile::TempDir,
}

fn start() -> Server {
    let runtime = Runtime::new().unwrap();
    let folder = tempfile::tempdir().unwrap();
    let mut config = WabiDbConfig::new(folder.path().to_path_buf(), [1; 32]);
    config.allow_init = true;
    let engine = Arc::new(runtime.block_on(WabiDbEngine::open(config)).unwrap());
    Server { runtime, engine, _folder: folder }
}

fn room(number: usize) -> String {
    format!("room-{}", number % ROOMS)
}

fn message(number: usize) -> EventToWrite {
    let record = MessageRecord {
        message_id: format!("message-{number}"),
        channel_id: room(number),
        author_user_id: number as u64 % PEOPLE + 1,
        author_device_id: "bench".into(),
        created_at_micros: number as i64,
        encrypted_body_ref: "See you at eight, I bring the drinks and the second controller.".into(),
        idempotency_key: None,
        edit_history: vec![],
        edited_at_micros: None,
        is_deleted: false,
        is_spoiler: false,
        files: vec![],
        extras: Default::default(),
    };
    EventToWrite {
        stream_id: record.channel_id.clone(),
        event_type: "message_created".into(),
        payload: messages::encode_record(&record),
    }
}

fn member(user_id: u64) -> EventToWrite {
    let record = ChannelMemberRecord { channel_id: room(0), user_id, joined_at_micros: 1, role: 0, nick: None };
    EventToWrite {
        stream_id: format!("channel_members:{}", room(0)),
        event_type: "channel_member_added".into(),
        payload: channel_members::encode_record(&record),
    }
}

async fn save(engine: &WabiDbEngine, events: Vec<EventToWrite>) {
    let command = CommandCommit {
        caller_user_id: 1,
        command_name: "bench".into(),
        idempotency_key: None,
        room_owner_precondition: None,
        events,
        essential: true,
    };
    engine.run_command(command).await.unwrap();
}

fn writing(c: &mut Criterion) {
    let server = start();
    let mut next = 0;
    let mut group = c.benchmark_group("writing");
    for people in [1, 50, 500] {
        group.throughput(Throughput::Elements(people as u64));
        group.bench_function(format!("{people} at once"), |b| {
            b.iter(|| {
                server.runtime.block_on(async {
                    let mut all = tokio::task::JoinSet::new();
                    for _ in 0..people {
                        next += 1;
                        let (engine, event) = (Arc::clone(&server.engine), message(next));
                        all.spawn(async move { save(&engine, vec![event]).await });
                    }
                    all.join_all().await;
                });
            });
        });
    }
    group.finish();
}

fn reading(c: &mut Criterion) {
    let server = start();
    server.runtime.block_on(async {
        for first in (0..MESSAGES).step_by(500) {
            save(&server.engine, (first..first + 500).map(message).collect()).await;
        }
        let everybody: Vec<u64> = (1..=PEOPLE).collect();
        for some in everybody.chunks(500) {
            save(&server.engine, some.iter().copied().map(member).collect()).await;
        }
    });
    let (state, first_room) = (server.engine.projection_state(), room(0));
    let mut group = c.benchmark_group("reading");
    group.bench_function("a message by its id", |b| {
        b.iter(|| message_lookup::get(state, black_box("message-54321")).unwrap().unwrap());
    });
    group.bench_function("the last 50 messages of a room", |b| {
        b.iter(|| MessagesProjection::list_messages_tail(state, black_box(&first_room), 50, false).unwrap());
    });
    group.bench_function("whether somebody is in a room", |b| {
        b.iter(|| ChannelMembersProjection::get_member(state, black_box(&first_room), 4321).unwrap().unwrap());
    });
    group.bench_function("all 10,000 people in a room", |b| {
        b.iter(|| ChannelMembersProjection::list_members(state, black_box(&first_room)).unwrap());
    });
    group.finish();
}

criterion_group!(benches, writing, reading);
criterion_main!(benches);
