# Redot projects in Lore

Link the directory containing the project config. Keep scenes, assets, scripts, import sidecars and UIDs together. Redot 26.3 stable Linux x64 (85e520394) loaded a disposable scene with `project.godot` and generated `.godot/`. The same fixture with only `project.Redot` did not load as a project on this build. Lore accepts both names as text. Opening locally delegates to the OS file association.

Desktop, browser folder uploads and wabi-sync skip exact components `.godot`, `.Redot` and `export_credentials.cfg`, ignoring ASCII case. Ordinary folders such as Redot and .Redot-art still sync. Review export presets, old engine projects and other files for embedded secrets before upload. These rules do not inspect content.

The Lore addon rejects new writes to those paths through stage and upload. Existing manifests and history are left alone because omissions could cause older sync clients to delete local files. This does not clean prior imports, Git mirrors or direct external CLI writes. If a secret was previously published, rotate it and arrange separate cleanup.

## Repeatable checks

- `cargo test --locked -p wabi-sync` exercises two local folders against a loopback HTTP fixture, including a conflicting edit, old remote private paths and a single changed script.
- `cargo test --locked -p wabi-lore engine_private_paths` checks the server predicate.
- `node --test frontend/scripts/lore-{local-changes,local-detection,workspace-presentation}.test.mjs` runs planner, observer and preview checks in Bash with Node 24.
- On a desktop build, link two disposable checkouts to a test room. Confirm a cache rebuild leaves no changes, editing one script stages only that script and a conflicting edit in the other checkout remains available. Verify both preview and OS association before release.
