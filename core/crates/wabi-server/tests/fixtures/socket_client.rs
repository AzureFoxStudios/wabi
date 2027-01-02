//! A Socket.IO client over the test router: polling transport, no network.
#![allow(dead_code)]
use axum::{
    body::{to_bytes, Body},
    http::{Method, Request, StatusCode},
    Router,
};
use serde_json::{json, Value};
use std::time::Duration;
use tower::ServiceExt;

#[path = "socket_connect.rs"]
mod socket_connect;

pub struct Client {
    app: Router,
    sid: String,
    pub socket_id: String,
    pub events: Vec<Value>,
}

impl Client {
    async fn transport(app: &Router, method: Method, path: &str, body: String) -> String {
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header("content-type", "text/plain;charset=UTF-8")
            .body(Body::from(body))
            .unwrap();
        let response = tokio::time::timeout(Duration::from_secs(30), app.clone().oneshot(request))
            .await
            .expect("socket transport stalled")
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        String::from_utf8(to_bytes(response.into_body(), 4 * 1024 * 1024).await.unwrap().to_vec()).unwrap()
    }

    fn path(&self) -> String {
        format!("/socket.io/?EIO=4&transport=polling&sid={}", self.sid)
    }

    /// Ask for a live connection with a `Bearer …` credential; the client and
    /// what it was told.
    pub async fn knock(app: &Router, bearer: &str) -> (Self, String) {
        let open = Self::transport(app, Method::GET, "/socket.io/?EIO=4&transport=polling", String::new()).await;
        let open: Value = serde_json::from_str(open.strip_prefix('0').unwrap()).unwrap();
        let mut client =
            Self { app: app.clone(), sid: open["sid"].as_str().unwrap().into(), socket_id: String::new(), events: vec![] };
        let token = bearer.strip_prefix("Bearer ").unwrap();
        Self::transport(app, Method::POST, &client.path(), format!("40{}", json!({ "token": token }))).await;
        let answer = socket_connect::within_connect_deadline(async {
            loop {
                let batch = Self::transport(&client.app, Method::GET, &client.path(), String::new()).await;
                let read = socket_connect::read_connect_batch(&batch, &mut client.events);
                for _ in 0..read.pings {
                    Self::transport(&client.app, Method::POST, &client.path(), "3".into()).await;
                }
                if let Some(answer) = read.answer {
                    break answer;
                }
            }
        })
        .await;
        (client, answer.to_string())
    }

    /// Connect with a `Bearer …` credential and wait for the first state.
    pub async fn connect(app: &Router, bearer: &str) -> Self {
        let (mut client, answer) = Self::knock(app, bearer).await;
        client.socket_id = socket_connect::accepted_socket_id(&answer).unwrap_or_else(|| panic!("refused: {answer}"));
        client.emit("join", json!("ignored")).await;
        client.event("init").await;
        client
    }

    pub async fn emit(&self, name: &str, payload: Value) {
        Self::transport(&self.app, Method::POST, &self.path(), format!("42{}", json!([name, payload]))).await;
    }

    /// The window is closed: the connection says goodbye, and nothing else.
    pub async fn close(self) {
        Self::transport(&self.app, Method::POST, &self.path(), "41".into()).await;
    }

    /// An event that the server answers with an ack, without waiting for it.
    pub async fn emit_for_answer(&self, name: &str, payload: Value) {
        Self::transport(&self.app, Method::POST, &self.path(), format!("421{}", json!([name, payload]))).await;
    }

    /// An event that the server answers with an ack, and that answer.
    pub async fn ask(&mut self, name: &str, payload: Value) -> Value {
        self.emit_for_answer(name, payload).await;
        let answer = tokio::time::timeout(Duration::from_secs(30), self.event("ack")).await;
        answer.unwrap_or_else(|_| panic!("no answer to {name}"))
    }

    async fn poll(&mut self) {
        let batch = Self::transport(&self.app, Method::GET, &self.path(), String::new()).await;
        for packet in batch.split('\u{1e}') {
            if let Some(event) = packet.strip_prefix("42") {
                self.events.push(serde_json::from_str(event).unwrap());
            } else if let Some(answer) = packet.strip_prefix("431") {
                // The ack of question 1. `ask` waits for each, so they can share the number.
                let answer: Value = serde_json::from_str(answer).unwrap();
                self.events.push(json!(["ack", answer[0]]));
            } else if packet == "2" {
                Self::transport(&self.app, Method::POST, &self.path(), "3".into()).await;
            }
        }
    }

    /// The first event with one of these names, kept or still to come.
    pub async fn one_of(&mut self, names: &[&str]) -> (String, Value) {
        // A time, not a number of packets: news of others comes in between, and an
        // account that starts dozens of connections at once waits its turn.
        let until = tokio::time::Instant::now() + Duration::from_secs(10);
        let mut polls = 0;
        while polls < 40 || tokio::time::Instant::now() < until {
            polls += 1;
            if let Some(at) = self.events.iter().position(|event| names.iter().any(|name| event[0] == *name)) {
                let event = self.events.remove(at);
                return (event[0].as_str().unwrap().into(), event[1].clone());
            }
            self.poll().await;
        }
        panic!("none of {names:?} arrived; got {:?}", self.events);
    }

    pub async fn event(&mut self, name: &str) -> Value {
        self.one_of(&[name]).await.1
    }

    /// Everything the server sent this client so far is in `events` after this.
    pub async fn settle(&mut self) {
        self.emit("get-role-definitions", json!(null)).await;
        self.event("role-definitions-updated").await;
    }

    /// Many events in one request, as a connection carries them when the app sends a burst.
    pub async fn burst(&self, events: &[(&str, Value)]) {
        for part in events.chunks(50) {
            let packets: Vec<String> = part.iter().map(|(name, payload)| format!("42{}", json!([name, payload]))).collect();
            Self::transport(&self.app, Method::POST, &self.path(), packets.join("\u{1e}")).await;
        }
    }

    /// How many of these came until this long from now.
    pub async fn count_for(&mut self, name: &str, wait: Duration) -> usize {
        let until = tokio::time::Instant::now() + wait;
        while tokio::time::timeout_at(until, self.poll()).await.is_ok() {}
        self.events.iter().filter(|event| event[0] == name).count()
    }

    pub async fn saw(&mut self, name: &str) -> bool {
        self.settle().await;
        self.events.iter().any(|event| event[0] == name)
    }
}
