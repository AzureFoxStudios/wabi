LEAD GROUP nodes-operator

=== L19: operator routes trust the loopback peer; behind a same-host proxy only an unthrottled secret remains ===
`operator_auth` (core/crates/wabi-server/src/api/operator.rs:~47-94) requires the TCP peer to be loopback plus x-operator-secret. With a same-host reverse proxy, tunnel (cloudflared, Caddy, nginx) or an Anchor pointed at localhost, every remote caller is a loopback peer. `checkpoint_jobs::routes()` is merged after the rate limiter (core/crates/wabi-server/src/app_router.rs:~1041-1050), so guessing the secret there is unthrottled; the compare leaks the secret length. What do docs/deployment/*.md and docs/SECURITY-MODEL.md tell operators to deploy (is a same-host proxy the recommended setup)? What can a holder of the operator secret do (reset-owner, revoke-all, checkpoints)? Is the secret generated with enough entropy or operator-chosen?

=== L20: an authenticated helper node can rewrite its own endpoint fields; media endpoint is node-supplied ===
Heartbeat lets a node rewrite endpoint, reachability and lan_reachable_at unvalidated (core/crates/wabi-server/src/nodes/mod.rs:~400-415); `sfu_endpoint` for a media room is node-supplied (core/crates/wabi-server/src/media/mod.rs:~200-204, api/media.rs:~320-337). What do clients do with those values — can a helper with only (say) a Backup capability steer clients' media or uploads to a host it chooses? Are capabilities checked on each node route?

=== L21: /readyz returns internal error text to anonymous callers ===
core/crates/wabi-server/src/app_router.rs:~557-561. What can appear in that text (paths, engine state)?
