//! What the live connections of one account take together, and what a connection takes in before
//! somebody signs in on it.
use std::time::Duration;

use futures::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::{protocol::frame::{coding::{Data, OpCode}, Frame}, Message};
use wabi_server::{app_router::build_app_router, live_accounts::ENOUGH};

#[path = "fixtures/socket_connect.rs"]
mod socket_connect;
#[path = "fixtures/private_chat_server.rs"]
mod private_chat_server;
use private_chat_server::{Server, Socket};

type Lines = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// The whole server at an address of its own.
async fn served(s: &Server) -> std::net::SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let app = build_app_router(s.state.clone()).into_make_service_with_connect_info::<std::net::SocketAddr>();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    address
}

async fn stranger(at: std::net::SocketAddr) -> Lines {
    let (mut lines, _) = tokio_tungstenite::connect_async(format!("ws://{at}/socket.io/?EIO=4&transport=websocket")).await.unwrap();
    assert!(lines.next().await.unwrap().unwrap().to_text().unwrap().starts_with('0'));
    lines
}

async fn signed_in(s: &Server, at: std::net::SocketAddr, who: u64) -> Lines {
    let mut lines = stranger(at).await;
    lines.send(Message::Text(format!("40{}", json!({"token": s.token(who)})).into())).await.unwrap();
    until(&mut lines, "40").await;
    lines
}

/// Read until something begins like this. `None`: the connection is over.
async fn until(lines: &mut Lines, start: &str) -> Option<String> {
    loop {
        let next = tokio::time::timeout(Duration::from_secs(20), lines.next()).await.expect("nothing came");
        let Some(Ok(Message::Text(text))) = next else { return None };
        if text.as_str() == "2" {
            lines.send(Message::Text("3".into())).await.ok()?;
        } else if text.starts_with(start) {
            return Some(text.to_string());
        }
    }
}

async fn ask(lines: &mut Lines) -> bool {
    lines.send(Message::Text(format!("42{}", json!(["get-role-definitions", null])).into())).await.is_ok()
        && until(lines, "42[\"role-definitions-updated\"").await.is_some()
}

async fn soon(what: &str, mut is_so: impl FnMut() -> bool) {
    for _ in 0..200 {
        if is_so() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("{what}");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_account_has_so_many_live_connections() {
    let s = Server::start().await;
    let here = axum::extract::ConnectInfo(std::net::SocketAddr::from(([127, 0, 0, 1], 42000)));
    let app = build_app_router(s.state.clone()).layer(axum::Extension(here));
    let count = |who: u64| s.state.live_accounts.connections_for_tests(who as i64);
    let open = || {
        let mut request = axum::http::Request::new(()).into_parts().0;
        request.extensions.insert(engineioxide::visitor::Visitor::default());
        request
    };

    let (first, answer) = Socket::knock(&app, &s.token(s.anna)).await;
    assert!(socket_connect::accepted_socket_id(&answer).is_some(), "{answer}");
    let more: Vec<_> = (1..100).map(|_| open()).collect();
    assert!(more.iter().all(|request| s.state.live_accounts.sign_in(s.anna as i64, request)));
    assert_eq!(count(s.anna), 100);

    // Without "auth-failed": the app tries again and nobody is signed out. Others notice nothing.
    let (_, answer) = Socket::knock(&app, &s.token(s.anna)).await;
    assert!(answer.starts_with("44") && answer.contains(ENOUGH) && !answer.contains("auth-failed"), "{answer}");
    let (_, answer) = Socket::knock(&app, &s.token(s.ben)).await;
    assert!(socket_connect::accepted_socket_id(&answer).is_some(), "{answer}");

    // One that ends makes room.
    first.hang_up().await;
    soon("the place was not free again", || count(s.anna) == 99).await;
    let (_, answer) = Socket::knock(&app, &s.token(s.anna)).await;
    assert!(socket_connect::accepted_socket_id(&answer).is_some(), "{answer}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_connection_that_reads_nothing_ends_when_too_much_waits() {
    let s = Server::start().await;
    let at = served(&s).await;
    let count = |who: u64| s.state.live_accounts.connections_for_tests(who as i64);
    let anna = signed_in(&s, at, s.anna).await;
    let mut ben = signed_in(&s, at, s.ben).await;
    assert_eq!((count(s.anna), count(s.ben)), (1, 1));
    let page = Value::String("a".repeat(1_000_000));
    for n in 0..60 {
        let _ = s.state.socket_io().unwrap().emit("page", &page).await;
        assert!(until(&mut ben, "42[\"page\"").await.is_some(), "{n}");
        if n == 20 {
            assert_eq!(count(s.anna), 1, "20 MB may wait");
        }
    }
    soon("it is still open", || count(s.anna) == 0).await;
    assert!(ask(&mut ben).await);
    drop(anna);
    // The app opens another one, and everything is as before.
    assert!(ask(&mut signed_in(&s, at, s.anna).await).await);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_websocket_takes_little_before_somebody_signs_in() {
    let s = Server::start().await;
    let at = served(&s).await;
    let event = format!("42{}", json!(["nothing", "a".repeat(200_000)]));
    let (begin, rest) = event.split_at(150_000);
    let part = |text: &str, kind, last| Message::Frame(Frame::message(text.to_owned(), OpCode::Data(kind), last));

    let mut nobody = stranger(at).await;
    // It may end while this is still on its way, and long before the time to sign in is over.
    let _ = nobody.send(part(begin, Data::Text, false)).await;
    // Nothing more is said: an answer to a ping inside an unfinished message would end it as well.
    let over = async { while let Some(Ok(_)) = nobody.next().await {} };
    tokio::time::timeout(Duration::from_secs(10), over).await.expect("it is still open");

    let mut anna = signed_in(&s, at, s.anna).await;
    anna.send(part(begin, Data::Text, false)).await.unwrap();
    anna.send(part(rest, Data::Continue, true)).await.unwrap();
    assert!(ask(&mut anna).await);
}
