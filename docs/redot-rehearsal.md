# Competition rehearsal record

## Local synthetic check

Use clean, trusted Linux checkouts of [sync](https://github.com/AzureFoxStudios/wabi/commit/40211dd22bd4e3358fc0ca322ea03024a331305f) and [dock](https://github.com/AzureFoxStudios/wabi/commit/ce9edc848d8578ddf709ffa2b0bed3eaf5955f25). The harness verifies the tracked Git trees and rejects visible working changes. It does not audit ignored files, installed software or build caches. Prepare the pinned Rust toolchain and locked dependencies in the sync checkout before running offline. Use an absolute path to a trusted Redot editor.

```bash
set -o pipefail
REDOT=/absolute/path/to/redot bash scripts/redot-rehearsal.sh /path/to/sync /path/to/dock 2>&1 | tee rehearsal.log
```

2026-12-29 17:40:32–17:41:58 UTC • Linux 6.18.64 x86_64 • Redot 26.3.stable.official.85e520394 • Cargo 1.93.1

| Check | Result |
| --- | --- |
| Cache churn, credentials and tracked sources | Pass in disposable scan |
| One script edit propagated, concurrent versions preserved | Pass in two folders with loopback HTTP |
| Scoped scene open, selected node and draft report | WABI_SCENE_OK |
| Local play and stop | WABI_PLAY_OK |
| Clean shutdown | Failed. Renderer resources and ObjectDB instances reported leaked |

The sync and editor fixtures are separate. No live account, asset pipeline, exported artifact, remote AI or second device participated. These checks cannot clear the competition gate.

## Real rehearsal still open

Record pass, fail or blocked for every item, with time, OS, build, actor and a restricted evidence link. Keep credentials and personal information out of the report.

- [ ] Obtain approval for a disposable room and project. Name two users and two authorized AI workers. Confirm each can see only the intended material. Record both workers' exact handoff acknowledgments. Test revocation and preserve guest work before expiry.
- [ ] Use separate accounts or enforce shared paid limits and observe costs before inviting anyone. Test approved same-WiFi invites if needed, with named accounts as fallback.
- [ ] Carry one permitted asset from ComfyUI TRELLIS.2 through Blender into Redot. Verify browser 3D preview and animation. Record source revision, import settings and screenshots.
- [ ] Sync the project between intended devices. Verify private caches and credentials remain local, source changes arrive and conflicting edits survive.
- [ ] Reproduce a scene bug, collect a reviewed clip or log and link the exact revision, file lines, wiki decision and card. Check phone and computer calls, camera selection and screen share if used.
- [ ] Have the second worker independently reproduce on the same revision. Apply a scoped fix, repeat both tests and export for the target platform. Record artifact hash, build log and reviewer decision after another authorized user runs it.
- [ ] List only failures affecting this handoff as release blockers. Record optional manual workarounds and unresolved diagnostics separately. No deployment or signup is part of this script.
