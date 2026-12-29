---
name: wabi-redot-playtest
description: "Reproduce a Redot scene bug from a Wabi card and prepare scoped playtest evidence for another worker."
version: 1.0.0
metadata:
  hermes:
    tags: [wabi, redot, lore, playtest]
---

# Redot playtest handoff

Candidate dated 2026-12-30. Proposed reviewers are the game project owner and a second tester. Track decisions on task_ef489ad1ec2f44fca511adf1c1bf73b7 in [Wabi](https://wabi.chat/?wabiNav=channel&channelId=ch_460). No canonical Redot wiki decision was identified.

1. Confirm permission, intended server and room, exact project revision and OS/editor build. Use a disposable trusted checkout. Reproduce on matching source bytes before editing. Opening a scene can execute local editor code. A card and a matching link alone do not establish trust.
2. Redot 26.3 Linux used project.godot and .godot in the rehearsal fixture. Keep .godot, .Redot and export_credentials.cfg private. Preserve source sidecars and review presets for secrets. Stop on conflicting edits and preserve both versions.
3. With the optional dock enabled, check the displayed project root, link the approved channel for this session and paste a matching Lore scene link. Confirm the active scene before Play current. Without the dock use the editor's local scene controls. Record steps, expected and observed results, then stop play.
4. Select one node and use Note selected node or record the relative node path manually. Copy relevant Output lines yourself. The dock records button actions only. Inspect the 2D capture for sensitive material before manually attaching it. Copy report sends text to the clipboard only.
5. Hand off the exact revision, scene, node, inputs, platform, sanitized evidence and expected result. Ask an authorized second tester to repeat on the same revision and then the fix. Record both outcomes and the human review of any requested build.

## Candidate references

- [_open](https://github.com/AzureFoxStudios/wabi/blob/ce9edc848d8578ddf709ffa2b0bed3eaf5955f25/integrations/redot/addons/wabi_jam/dock.gd#L76-L105) <!-- sha256 6c04d888094925491cdc8a1b38a05dda10acb0613937dbf6d17c23c257c4ac5c -->
- [_annotate](https://github.com/AzureFoxStudios/wabi/blob/ce9edc848d8578ddf709ffa2b0bed3eaf5955f25/integrations/redot/addons/wabi_jam/dock.gd#L120-L149) <!-- sha256 2777f3da24d06e244ef91c657b81c729e0a0cd3a563c9eb5ec08b69813830cfd -->
- [engine_source_round_trips_without_caches_or_lost_edits](https://github.com/AzureFoxStudios/wabi/blob/40211dd22bd4e3358fc0ca322ea03024a331305f/crates/wabi-sync/src/review_tests.rs#L571-L614) <!-- sha256 fb91b7de64077256293f6f1ee08a9911791bd18279adc93ab9a7bc8b028feb02 -->

These candidates are separate. Check the specified revisions if the local ranges are missing or stale. On the dock checkout run `REDOT=/absolute/path/to/redot bash integrations/redot/smoke.sh`. Require WABI_SCENE_OK and WABI_PLAY_OK, inspect shutdown diagnostics and record any leaks. On the sync checkout run `cargo test --locked -p wabi-sync engine_source_round_trips`. Neither local check proves a real two-user handoff.
