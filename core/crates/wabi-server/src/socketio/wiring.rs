#[allow(dead_code)]
pub fn create_socket_layer(app: Arc<AppState>) -> SocketIoLayer {
    use crate::event_budget::{Event, Kind};
    let app_for_broadcast = app.clone();
    let connected_users: ConnectedUsers = Arc::new(RwLock::new(HashMap::new()));
    // Publish the presence map so non-socket handlers (admin stats
    // "online now") can read it. Same OnceLock pattern as whiteboard_versions.
    publish_connected_users(connected_users.clone());
    let group_call_sessions: GroupCallSessions = Arc::new(RwLock::new(HashMap::new()));
    // Channel-ban eviction runs with only AppState; let it reach the live calls.
    *app.group_call_sessions.write().expect("group call handle lock poisoned") =
        Some(Arc::new(group_call_sessions.clone()));
    let voice_channels: VoiceChannels = Arc::new(RwLock::new(HashMap::new()));
    *app.voice_channels.write().expect("voice roster handle lock poisoned") =
        Some(Arc::new(voice_channels.clone()));
    let watch_rooms = crate::watch_together::new_rooms();
    *app.watch_rooms.write().expect("watch rooms handle lock poisoned") =
        Some(Arc::new(watch_rooms));
    let state = SioState {
        app,
        connected_users,
        voice_channels,
        group_call_sessions,
        breakout_rooms: Arc::new(RwLock::new(HashMap::new())),
        roster_cache: Arc::new(tokio::sync::Mutex::new(None)),
        event_budgets: Default::default(),
    };

    *app_for_broadcast.socket_state.write().expect("socket state handle lock poisoned") =
        Some(Arc::new(SweepState::new(state.clone())));

    // Spawn the periodic sweep task for stale Socket.IO state. Safety
    // net for on_disconnect failures. WABI_AUDIT_REPORT.md #3-#5.
    // Idle scheduling holds only a weak Authority reference. Each actual
    // sweep retains its upgraded state through accepted-operation completion.
    let _sweep_handle = spawn_sweep_loop(state.clone());

    let (layer, io) = SocketIo::builder()
        .with_state(state)
        // Who opens a connection and does not sign in is cut off after this.
        .connect_timeout(std::time::Duration::from_secs(20))
        // Who may send how much is decided in `live_requests`. The library also uses
        // it for what it sends at once, but never more than the 128 events it keeps for
        // somebody; most are well under a kilobyte.
        .max_payload(MEMBER_REQUEST_BYTES)
        .build_layer();

    // Layers run outermost first: authorize_socket_connect, then the
    // middleware that installs every handler, both before the library inserts
    // the socket and sends "40". The connect handler runs after that send and
    // set_connected; it opens the connect gate last. Handler bodies wait for
    // that gate, so an event sent right after "40" is held, never dropped,
    // and no handler exists for a refused connection.
    io.ns(
        "/",
        (|socket: SocketRef, State(state): State<SioState>| {
            #[cfg(test)]
            connect_handler_test_hook(&socket);
            info!("[sio] connected: {}", socket.id);
            // A denial committed before this point may have swept before
            // insertion; re-check now that later sweeps can find the socket.
            state.app.instance_operations.spawn(recheck_admitted_socket(socket.clone(), state.clone()));
            open_connect_gate(&socket);
        })
        .with(|socket: SocketRef, State(state): State<SioState>, io: SocketIo| {
            install_connect_gate(&socket);
            socket.extensions.insert(VoiceAdmissionEpochs::default());
            socket.extensions.insert(MediaLeftOut::default());
            if let Some(account) = resolve_sio_identity(&socket) {
                socket.extensions.insert(state.event_budgets.of(account.user_id));
            }

            // socketioxide does not create Socket.IO's conventional per-ID
            // room. Peer signaling and targeted call-control address it.
            if socket.extensions.get::<SioIdentity>().is_some() {
                socket.join(socket.id.to_string());
            }
            if socket.extensions.get::<GuestViewer>().is_some() {
                socket.join(GUEST_SOCKETS);
            }

            // Owned callbacks retain membership and one current credential
            // proof through mutation/publication. Reentrant identity checks
            // reuse that proof instead of taking a reader behind a queued
            // denial writer. Group membership handlers acquire their writer;
            // account ban uses the separate credential-writer path below.
            socket.on("join", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(username): Data<String>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Start, "join", &username), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_join(socket, username, s, io).await })
                }
            });

            socket.on("update-profile", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(cmd): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Told, "update-profile", &cmd), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_update_profile(socket, cmd, s, io).await })
                }
            });

            // Legacy alias used by the profile-picture upload flow.
            socket.on("n", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(cmd): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Told, "n", &cmd), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_update_profile(socket, cmd, s, io).await })
                }
            });

            // Self-selected presence (active/away/busy/invisible). Invisible
            // broadcasts masked as "offline". Clients re-assert their stored
            // choice after every (re)connect via this same event.
            socket.on("set-presence", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Told, "set-presence", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_set_presence(socket, data, s, io).await })
                }
            });

            socket.on("rejoin", |socket: SocketRef, Data(_session_id): Data<String>| async move {
                if connect_gate_open(&socket).await {
                    let _ = socket.emit("rejoin-failed", &json!({ "reason": "sessions not persisted" }));
                }
            });

            socket.on("join-channel", {
                let s = state.clone();
                move |socket: SocketRef, Data(channel_id): Data<String>| {
                    let s = s.clone();
                    scoped_socket_event(Event::new(Kind::History, "join-channel", &channel_id), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_join_channel(socket, channel_id, s).await })
                }
            });

            socket.on("message", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(cmd): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Message, "message", &cmd), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_message(socket, cmd, s, io).await })
                }
            });

            socket.on("load-history", {
                let s = state.clone();
                move |socket: SocketRef, Data(req): Data<Value>| {
                    let s = s.clone();
                    scoped_socket_event(Event::new(Kind::History, "load-history", &req), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_load_history(socket, req, s).await })
                }
            });

            socket.on("load-pins", {
                let s = state.clone();
                move |socket: SocketRef, Data(req): Data<Value>| {
                    let s = s.clone();
                    scoped_socket_event(Event::new(Kind::History, "load-pins", &req), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_load_pins(socket, req, s).await })
                }
            });

            socket.on("delete-message", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(cmd): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    let (state, live) = (s.clone(), io.clone());
                    scoped_socket_event_then(Event::new(Kind::Ordinary, "delete-message", &cmd), s.app.instance_operations.clone(), socket.clone(), async move {
                        let _membership = state.app.membership_gate.clone().read_owned().await;
                        on_delete_message(socket, cmd, state.clone(), live).await
                    }, move |closing| async move { closing.finish(&s, &io).await })
                }
            });

            socket.on("typing", {
                let s = state.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone();
                    scoped_socket_event(Event::new(Kind::Live, "typing", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_typing(socket, data, s).await })
                }
            });

            socket.on("clear-channel-messages", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(cmd): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "clear-channel-messages", &cmd), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_clear_channel_messages(socket, cmd, s, io).await })
                }
            });

            socket.on("watch-time", {
                let s = state.clone();
                move |socket: SocketRef, Data(data): Data<Value>, ack: AckSender| {
                    let s = s.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "watch-time", &data), s.app.instance_operations.clone(), socket.clone(), async move { on_watch_time(socket, data, ack).await })
                }
            });
            socket.on("watch-join", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "watch-join", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_watch_join(socket, data, s, io).await })
                }
            });
            socket.on("watch-leave", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "watch-leave", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_watch_leave(socket, data, s, io).await })
                }
            });
            socket.on("watch-add", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "watch-add", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_watch_add(socket, data, s, io).await })
                }
            });
            socket.on("watch-remove", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "watch-remove", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_watch_remove(socket, data, s, io).await })
                }
            });
            socket.on("watch-move", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "watch-move", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_watch_move(socket, data, s, io).await })
                }
            });
            socket.on("watch-play", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "watch-play", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_watch_control(socket, data, s, io, PlayAction::Play).await })
                }
            });
            socket.on("watch-pause", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "watch-pause", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_watch_control(socket, data, s, io, PlayAction::Pause).await })
                }
            });
            socket.on("watch-seek", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "watch-seek", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_watch_control(socket, data, s, io, PlayAction::Seek).await })
                }
            });
            socket.on("watch-skip", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "watch-skip", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_watch_control(socket, data, s, io, PlayAction::Skip).await })
                }
            });
            socket.on("watch-ended", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "watch-ended", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_watch_ended(socket, data, s, io).await })
                }
            });
            socket.on("watch-mode", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "watch-mode", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_watch_mode(socket, data, s, io).await })
                }
            });
            socket.on("watch-vote", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "watch-vote", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_watch_vote(socket, data, s, io).await })
                }
            });

            socket.on("voice-channel-join", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "voice-channel-join", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_voice_channel_join(socket, data, s, io).await })
                }
            });

            socket.on("voice-channel-subscribe", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "voice-channel-subscribe", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_voice_channel_subscribe(socket, data, s, io).await })
                }
            });

            socket.on("voice-channel-unsubscribe", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "voice-channel-unsubscribe", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_voice_channel_unsubscribe(socket, data, s, io).await })
                }
            });

            socket.on("voice-channel-leave", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "voice-channel-leave", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_voice_channel_leave(socket, data, s, io).await })
                }
            });

            socket.on("voice-channel-kick", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "voice-channel-kick", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_voice_channel_kick(socket, data, s, io).await })
                }
            });

            socket.on("set-voice-transmit-mode", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "set-voice-transmit-mode", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_set_voice_transmit_mode(socket, data, s, io).await })
                }
            });

            socket.on("voice-self-state", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "voice-self-state", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_voice_self_state(socket, data, s, io).await })
                }
            });

            socket.on("call-initiate", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Told, "call-initiate", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_call_initiate(socket, data, s, io).await })
                }
            });

            socket.on("call-answer", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "call-answer", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_call_answer(socket, data, s, io).await })
                }
            });

            socket.on("call-reject", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "call-reject", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_call_reject(socket, data, s, io).await })
                }
            });

            socket.on("call-cancel", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "call-cancel", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_call_cancel(socket, data, s, io).await })
                }
            });

            socket.on("call-end", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "call-end", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_call_end(socket, data, s, io).await })
                }
            });

            socket.on("call-route-change", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "call-route-change", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_call_route_change(socket, data, s, io).await })
                }
            });

            socket.on("group-call-leave", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "group-call-leave", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_group_call_leave(socket, data, s, io).await })
                }
            });

            socket.on("group-call-stop-ringing", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "group-call-stop-ringing", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_group_call_stop_ringing(socket, data, s, io).await })
                }
            });

            socket.on("create-dm", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "create-dm", &data), s.app.instance_operations.clone(), socket.clone(), async move {
                        // Before the gate: what is left of a chat both people deleted goes in short
                        // turns, and everybody else gets on in between.
                        let who = socket.extensions.get::<SioIdentity>().filter(|handshake| !handshake.is_guest).map(|handshake| handshake.user_id);
                        let other = data.get("targetUserId").and_then(Value::as_str).and_then(|id| id.strip_prefix("user-").unwrap_or(id).parse::<i64>().ok());
                        if let (Some(who), Some(other)) = (who, other) {
                            let chat = crate::api::ai_private_chat::chat_id(who, other);
                            if let Err(error) = crate::conversation_erase::finish_before_opening(&s.app, &chat).await {
                                warn!("[sio] create-dm: {} is not completely erased yet: {}", chat, error);
                            }
                        }
                        let _membership = s.app.membership_gate.clone().write_owned().await;
                        on_create_dm(socket, data, s, io).await
                    })
                }
            });

            socket.on("create-group", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "create-group", &data), s.app.instance_operations.clone(), socket.clone(), async move { on_create_group(socket, data, s, io).await })
                }
            });

            socket.on("delete-dm", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    let app = s.app.clone();
                    scoped_socket_event_then(Event::new(Kind::Ordinary, "delete-dm", &data), app.instance_operations.clone(), socket.clone(), async move {
                        // Before the gate: where the files of the chat are used takes a look at everything.
                        let app = s.app.clone();
                        let who = socket.extensions.get::<SioIdentity>().filter(|handshake| !handshake.is_guest).map(|handshake| handshake.user_id);
                        let looked = match (who, data.get("channelId").and_then(Value::as_str)) {
                            (Some(who), Some(chat)) => crate::conversation_erase::look_before_delete(&app, chat, who).await,
                            _ => None,
                        };
                        let _membership = s.app.membership_gate.clone().write_owned().await;
                        on_delete_dm(socket, data, s, io, looked.as_ref()).await
                    }, move |channel_id| async move {
                        // A big chat is erased in short turns, and everybody else gets on in between.
                        if let Err(error) = crate::conversation_erase::finish_in_turns(&app, &channel_id).await {
                            warn!("[sio] delete-dm: {} is not completely erased yet: {}", channel_id, error);
                        }
                    })
                }
            });

            socket.on("ban-user", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "ban-user", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_ban_user(socket, data, s, io).await })
                }
            });

            socket.on("voice-mute", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "voice-mute", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().write_owned().await; on_voice_mute(socket, data, s, io).await })
                }
            });

            socket.on("voice-unmute", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "voice-unmute", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().write_owned().await; on_voice_unmute(socket, data, s, io).await })
                }
            });

            socket.on("voice-deafen", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "voice-deafen", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().write_owned().await; on_voice_deafen(socket, data, s, io).await })
                }
            });

            socket.on("voice-undeafen", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "voice-undeafen", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().write_owned().await; on_voice_undeafen(socket, data, s, io).await })
                }
            });

            socket.on("kick-group-member", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "kick-group-member", &data), s.app.instance_operations.clone(), socket.clone(), async move { on_kick_group_member(socket, data, s, io).await })
                }
            });

            socket.on("leave-group", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "leave-group", &data), s.app.instance_operations.clone(), socket.clone(), async move { on_leave_group(socket, data, s, io).await })
                }
            });

            socket.on("add-group-member", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "add-group-member", &data), s.app.instance_operations.clone(), socket.clone(), async move { on_add_group_member(socket, data, s, io).await })
                }
            });

            socket.on("update-group-avatar", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "update-group-avatar", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_update_group_avatar(socket, data, s, io).await })
                }
            });

            socket.on("edit-message", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Told, "edit-message", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_edit_message(socket, data, s, io).await })
                }
            });

            socket.on("toggle-pin-message", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "toggle-pin-message", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_toggle_pin(socket, data, s, io).await })
                }
            });

            // Calling diagnostics RTT echo for the wabidb relay transport
            // (2026-08-27): the client stamps {t} and measures the round
            // trip on `wabidb-pong`. Stateless by design — no DB/state IO.
            socket.on("wabidb-ping", {
                move |socket: SocketRef, Data(data): Data<Value>| async move {
                    if connect_gate_open(&socket).await {
                        let _ = socket.emit("wabidb-pong", &data);
                    }
                }
            });

            socket.on("call-offer", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "call-offer", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_call_offer(socket, data, s, io).await })
                }
            });

            socket.on("call-answer-sdp", {
                let io = io.clone();
                let app = state.app.clone();
                let s = state.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let my_stable = get_my_stable_id(&socket, &app.config.jwt_secret);
                    let target_id = data.get("targetId").and_then(|v| v.as_str()).map(String::from);
                    let answer = data.get("answer").cloned();
                    let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "call-answer-sdp", &data), s.app.instance_operations.clone(), socket.clone(), async move {
                        let _membership = s.app.membership_gate.read().await;
                        if let (Some(target), Some(ans)) = (target_id, answer) {
                            // SEC-3: answers only flow within a call relationship,
                            // and never for community voice (relay/SFU only).
                            if !scoped_call_p2p_consent(&s, &socket, Some(&target), &data).await {
                                warn!("[sio] call-answer-sdp consent denied: socket {} ({}) -> {}", socket.id, my_stable, target);
                                return;
                            }
                            let _ = io.to(target).emit("call-answer-sdp", &json!({ "answer": ans, "senderId": my_stable, "channelId": data["channelId"] })).await;
                        }
                    })
                }
            });

            socket.on("call-ice-candidate", {
                let io = io.clone();
                let app = state.app.clone();
                let s = state.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let my_stable = get_my_stable_id(&socket, &app.config.jwt_secret);
                    let target_id = data.get("targetId").and_then(|v| v.as_str()).map(String::from);
                    let candidate = data.get("candidate").cloned();
                    let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "call-ice-candidate", &data), s.app.instance_operations.clone(), socket.clone(), async move {
                        let _membership = s.app.membership_gate.read().await;
                        if let (Some(target), Some(cand)) = (target_id, candidate) {
                            // SEC-3: ICE candidates only flow within a call relationship,
                            // and never for community voice (relay/SFU only).
                            if !scoped_call_p2p_consent(&s, &socket, Some(&target), &data).await {
                                warn!("[sio] call-ice-candidate consent denied: socket {} ({}) -> {}", socket.id, my_stable, target);
                                return;
                            }
                            let _ = io.to(target).emit("call-ice-candidate", &json!({ "candidate": cand, "senderId": my_stable, "channelId": data["channelId"] })).await;
                        }
                    })
                }
            });

            socket.on("get-emojis", {
                let s = state.clone();
                move |socket: SocketRef| {
                    let s = s.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "get-emojis", &()), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; handle_get_emojis(socket, &s).await })
                }
            });

            socket.on("delete-emoji", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "delete-emoji", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; handle_delete_emoji(socket, data, &s, &io).await })
                }
            });

            socket.on("add-emoji-reaction", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    let app = s.app.clone();
                    // A role reaction changes who may open rooms: it takes the gate as a writer, after the reader here is gone.
                    scoped_socket_event_then(Event::new(Kind::Ordinary, "add-emoji-reaction", &data), app.instance_operations.clone(), socket.clone(), async move {
                        let _membership = s.app.membership_gate.clone().read_owned().await;
                        on_add_emoji_reaction(socket, data, s, io).await
                    }, move |reaction| async move {
                        crate::api::server_center::apply_reaction_role(&app, reaction.user_id, &reaction.channel_id, &reaction.message_id, &reaction.emoji_id, true).await;
                    })
                }
            });

            socket.on("remove-emoji-reaction", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    let app = s.app.clone();
                    // A role reaction changes who may open rooms: it takes the gate as a writer, after the reader here is gone.
                    scoped_socket_event_then(Event::new(Kind::Ordinary, "remove-emoji-reaction", &data), app.instance_operations.clone(), socket.clone(), async move {
                        let _membership = s.app.membership_gate.clone().read_owned().await;
                        on_remove_emoji_reaction(socket, data, s, io).await
                    }, move |reaction| async move {
                        crate::api::server_center::apply_reaction_role(&app, reaction.user_id, &reaction.channel_id, &reaction.message_id, &reaction.emoji_id, false).await;
                    })
                }
            });

            socket.on("get-role-definitions", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "get-role-definitions", &()), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; handle_get_role_definitions(socket, &io, &s).await })
                }
            });

            socket.on("assign-role", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    // Authorization changes must serialize their commit, readback
                    // and publication against other gated socket operations.
                    scoped_socket_event(Event::new(Kind::Ordinary, "assign-role", &data), s.app.instance_operations.clone(), socket.clone(), async move { let seen = rooms_before_role_change(&s, &io, &data).await; let _membership = s.app.membership_gate.clone().write_owned().await; handle_assign_role(socket, data, &s, &io, seen).await })
                }
            });

            socket.on("admin-ban-user", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    // Account denial validates under its own credential writer;
                    // it must not enter the ordinary retained-reader scope.
                    async move {
                        if !connect_gate_open(&socket).await {
                            return;
                        }
                        crate::instance_operations::scoped(s.app.instance_operations.clone(), async move { let _membership = s.app.membership_gate.clone().write_owned().await; handle_admin_ban_user(socket, data, &s, &io).await }).await
                    }
                }
            });

            socket.on("admin-unban-user", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    // Ban-state changes serialize like role changes.
                    scoped_socket_event(Event::new(Kind::Ordinary, "admin-unban-user", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().write_owned().await; handle_admin_unban_user(socket, data, &s, &io).await })
                }
            });

            socket.on("toggle-reception", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "toggle-reception", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; handle_toggle_reception(socket, data, &s, &io).await })
                }
            });

            socket.on("remove-role", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "remove-role", &data), s.app.instance_operations.clone(), socket.clone(), async move { let seen = rooms_before_role_change(&s, &io, &data).await; let _membership = s.app.membership_gate.clone().write_owned().await; handle_remove_role(socket, data, &s, &io, seen).await })
                }
            });

            socket.on("lore-roles-list", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    // Role-definition reads serialize like other gated socket operations.
                    scoped_socket_event(Event::new(Kind::Ordinary, "lore-roles-list", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().write_owned().await; handle_lore_roles_list(socket, data, &s, &io).await })
                }
            });

            socket.on("lore-roles-upsert", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    // Role-definition writes serialize like assign-role.
                    scoped_socket_event(Event::new(Kind::Ordinary, "lore-roles-upsert", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().write_owned().await; handle_lore_roles_upsert(socket, data, &s, &io).await })
                }
            });

            socket.on("lore-roles-delete", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "lore-roles-delete", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().write_owned().await; handle_lore_roles_delete(socket, data, &s, &io).await })
                }
            });

            socket.on("lore-roles-set-default", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "lore-roles-set-default", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().write_owned().await; handle_lore_roles_set_default(socket, data, &s, &io).await })
                }
            });

            socket.on("lore-roles-set-guest-files", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "lore-roles-set-guest-files", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().write_owned().await; handle_lore_roles_set_guest_files(socket, data, &s, &io).await })
                }
            });

            socket.on("get-badge-catalog", {
                let s = state.clone();
                move |socket: SocketRef| {
                    let s = s.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "get-badge-catalog", &()), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; handle_get_badge_catalog(socket, &s).await })
                }
            });

            socket.on("assign-badge", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "assign-badge", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; handle_assign_badge(socket, data, &s, &io).await })
                }
            });

            socket.on("remove-badge", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "remove-badge", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; handle_remove_badge(socket, data, &s, &io).await })
                }
            });

            socket.on("update-channel-settings", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "update-channel-settings", &data), s.app.instance_operations.clone(), socket.clone(), async move { handle_update_channel_settings(socket, data, &s, &io).await })
                }
            });

            socket.on("set-role-display-name", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "set-role-display-name", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; handle_set_role_display_name(socket, data, &s, &io).await })
                }
            });

            socket.on("join-wabidb-call", {
                let s = state.clone();
                let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone();
                    let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "join-wabidb-call", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_join_wabidb_call(socket, data, s, io).await })
                }
            });

            socket.on("wabidb-media", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Media, "wabidb-media", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_wabidb_media(socket, data, s, io).await })
                }
            });

            // Answered with an ack. None comes from an older server, or when the line is full.
            socket.on("wabidb-pictures", {
                let s = state.clone();
                move |socket: SocketRef, Data(data): Data<Value>, ack: AckSender| {
                    let s = s.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "wabidb-pictures", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_wabidb_pictures(socket, data, s, ack).await })
                }
            });

            socket.on("start-screen-share", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "start-screen-share", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_start_screen_share(socket, data, s, io).await })
                }
            });

            socket.on("stop-screen-share", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "stop-screen-share", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_stop_screen_share(socket, data, s, io).await })
                }
            });

            // The page records only after a yes to this.
            socket.on("call-recording-set-active", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>, ack: AckSender| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "call-recording-set-active", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_call_recording_set_active(socket, data, s, io, ack).await })
                }
            });

            socket.on("webrtc-offer", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "webrtc-offer", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_webrtc_offer(socket, data, s, io).await })
                }
            });

            socket.on("webrtc-answer", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "webrtc-answer", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_webrtc_answer(socket, data, s, io).await })
                }
            });

            socket.on("webrtc-ice-candidate", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "webrtc-ice-candidate", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_webrtc_ice_candidate(socket, data, s, io).await })
                }
            });

            socket.on("p2p-offer", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "p2p-offer", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_p2p_offer(socket, data, s, io).await })
                }
            });

            socket.on("p2p-answer", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "p2p-answer", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_p2p_answer(socket, data, s, io).await })
                }
            });

            socket.on("p2p-ice-candidate", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "p2p-ice-candidate", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_p2p_ice_candidate(socket, data, s, io).await })
                }
            });

            socket.on("create-thread", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "create-thread", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_create_thread(socket, data, s, io).await })
                }
            });

            socket.on("pin-channel", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "pin-channel", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_pin_channel(socket, data, s, io).await })
                }
            });

            socket.on("unpin-channel", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "unpin-channel", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_unpin_channel(socket, data, s, io).await })
                }
            });

            socket.on("reorder-channels", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "reorder-channels", &data), s.app.instance_operations.clone(), socket.clone(), async move { on_reorder_channels(socket, data, s, io).await })
                }
            });

            socket.on("retry-message", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "retry-message", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_retry_message(socket, data, s, io).await })
                }
            });

            socket.on("mark-messages-as-read", {
                let s = state.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "mark-messages-as-read", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_mark_messages_as_read(socket, data, s).await })
                }
            });

            socket.on("mark-channel-as-read", {
                let s = state.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "mark-channel-as-read", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_mark_channel_as_read(socket, data, s).await })
                }
            });

            socket.on("sync-newer", {
                let s = state.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone();
                    scoped_socket_event(Event::new(Kind::History, "sync-newer", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_sync_newer(socket, data, s).await })
                }
            });

            socket.on("create-breakout-rooms", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "create-breakout-rooms", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().write_owned().await; on_create_breakout_rooms(socket, data, s, io).await })
                }
            });

            socket.on("close-breakout-rooms", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    let app = s.app.clone();
                    // Closing the files reads everything stored: nobody may have to wait for it.
                    scoped_socket_event_then(Event::new(Kind::Ordinary, "close-breakout-rooms", &data), app.instance_operations.clone(), socket.clone(), async move {
                        let seen = seen_before_closing_breakouts(&socket, &s, &io, &data).await;
                        let _membership = s.app.membership_gate.clone().write_owned().await;
                        on_close_breakout_rooms(socket, data, s, io, seen).await
                    }, move |closing| async move { crate::upload_uses::close_files_of_noted_rooms(&app, &closing).await; })
                }
            });

            socket.on("move-user-to-breakout", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "move-user-to-breakout", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_move_user_to_breakout(socket, data, s, io).await })
                }
            });

            socket.on("move-user-to-voice-channel", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "move-user-to-voice-channel", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_move_user_to_voice_channel(socket, data, s, io).await })
                }
            });

            socket.on("whiteboard:join", {
                let s = state.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone();
                    scoped_socket_event(Event::new(Kind::History, "whiteboard:join", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_whiteboard_join(socket, data, s).await })
                }
            });

            socket.on("whiteboard:leave", {
                let s = state.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "whiteboard:leave", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_whiteboard_leave(socket, data, s).await })
                }
            });

            socket.on("whiteboard:snapshot", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Told, "whiteboard:snapshot", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_whiteboard_snapshot(socket, data, s, io).await })
                }
            });

            socket.on("whiteboard:save", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Told, "whiteboard:save", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_whiteboard_save(socket, data, s, io).await })
                }
            });

            socket.on("whiteboard:patch", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Live, "whiteboard:patch", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_whiteboard_patch(socket, data, s, io).await })
                }
            });

            socket.on("whiteboard:cursor", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Live, "whiteboard:cursor", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_whiteboard_cursor(socket, data, s, io).await })
                }
            });

            // game-sync addon
            socket.on("game:join", {
                let s = state.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "game:join", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_game_join(socket, data, s).await })
                }
            });
            socket.on("game:leave", {
                let s = state.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "game:leave", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_game_leave(socket, data, s).await })
                }
            });
            socket.on("game:create", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "game:create", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_game_create(socket, data, s, io).await })
                }
            });
            socket.on("game:claim", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "game:claim", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_game_claim(socket, data, s, io).await })
                }
            });
            socket.on("game:move", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "game:move", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_game_move(socket, data, s, io).await })
                }
            });
            socket.on("game:pass", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "game:pass", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_game_pass(socket, data, s, io).await })
                }
            });
            socket.on("game:resign", {
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, Data(data): Data<Value>| {
                    let s = s.clone(); let io = io.clone();
                    scoped_socket_event(Event::new(Kind::Ordinary, "game:resign", &data), s.app.instance_operations.clone(), socket.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_game_resign(socket, data, s, io).await })
                }
            });

            socket.on_disconnect({
                let s = state.clone(); let io = io.clone();
                move |socket: SocketRef, _reason: socketioxide::socket::DisconnectReason| {
                    let s = s.clone(); let io = io.clone();
                    // Held bodies of a socket that never finished connecting
                    // are discarded; cleanup itself runs ungated.
                    close_connect_gate(&socket);
                    crate::instance_operations::scoped(s.app.instance_operations.clone(), async move { let _membership = s.app.membership_gate.clone().read_owned().await; on_disconnect(socket, s, io).await })
                }
            });
            // A connect that fails after this point leaves the socket in the
            // namespace; close it once it is plainly never going to connect.
            tokio::spawn(drop_unsettled_socket(socket.clone()));
            Ok::<(), std::convert::Infallible>(())
        })
        .with(authorize_socket_connect),
    );
    // A direct handle for everyone who must broadcast immediately. Only now: the sweep
    // task already runs, and until "/" exists every use of the handle panics.
    app_for_broadcast.set_socket_io(io);
    announce_room_changes(&app_for_broadcast);
    announce_ai_changes(&app_for_broadcast);

    layer
}
