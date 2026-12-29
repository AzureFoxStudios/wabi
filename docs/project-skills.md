# Local project skills prototype

Use the existing .agents/skills/wabi folders. The two new guides are ordinary SKILL.md files. An optional Node 24 profile reuses the Project connector's room lookup and MCP stdio transport. It makes no changes to the hosted connector or project UI.

## Operator setup

1. Use a trusted checkout on a host controlled by the operator. Read each skill and its references. Compute `sha256sum .agents/skills/wabi/wabi-{wabidb-replay,redot-playtest}/SKILL.md`. Approve only the exact reviewed content. The following digests identify this candidate.
2. In a private file outside the repository, set up a dedicated version 1 Project connection for one authorized bot and room. Limit access to its operator. Use one process per project and worker identity. Keep credentials and the connection file away from models. Example values follow.
3. Expose only the stdio process to a restricted worker. A local shell with repository access can read local files directly. This profile gates its own responses and cannot isolate an unrestricted shell. CLI mode is for trusted operators.

```json
{
  "version": 1,
  "serverUrl": "https://example.invalid",
  "channelId": "ch_460",
  "botToken": "replace locally",
  "skills": {
    "wabi-wabidb-replay": "07a3f78c41a1e7bbce56dc8390a3219fd215ffc965cde2d76a6764e1acadc563",
    "wabi-redot-playtest": "9fe5e9dbbc66faf020e0f90bb777536634739d9fa3318c69a41fedbe2e64a6d3"
  }
}
```

```sh
node scripts/wabi-project-skills.mjs --connection /private/project.json stdio
node scripts/wabi-project-skills.mjs --connection /private/project.json list ch_460
node scripts/wabi-project-skills.mjs --connection /private/project.json read ch_460 wabi-wabidb-replay 07a3f78c41a1e7bbce56dc8390a3219fd215ffc965cde2d76a6764e1acadc563
```

Call `list_project_skills` with channelId. Pass channelId, name and exact revision from the listing to `read_project_skill`. Both calls recheck the bot's current planning or Lore room membership and reread local policy. Each response contains only approved data. The catalog supports 16 reviewed skills up to 32 KiB each with Wabi's single-line quoted description and numeric version header. Discovery verifies each digest locally and returns summaries only. A changed approved document stops discovery until reviewed or removed from policy.

## References and handoff

A selected guide includes GitHub links pinned to exact commits. Each source link has a symbol label, inclusive line range and a SHA-256 comment over those lines joined by LF without a final separator. Local checks report matches, stale or unavailable. Redot references target two distinct candidate trees, so missing files on main are expected. A matching excerpt does not establish the checkout's complete revision.

Use the existing wiki reader separately for linked decisions. For Lore snippets, first establish a corresponding cached Lore revision and independent file hash. Use the separately approved pinned reader with the returned path, start and end only after that mapping is verified. Git commit IDs alone do not establish a Lore revision. No automatic retrieval, instruction execution, or hosted tool installation occurs.

For a handoff card, paste the skill's repository permalink and the exact name and digest from discovery alongside the acceptance test and unresolved source checks. Propose a revision through a scoped branch with changed evidence, bumped version and reviewer request. After human review, update the digest in the private file. Remove a grant to revoke it.

## Reproduce

Run `node --test scripts/tests/wabi-project-skills.test.mjs` to exercise separate CLI and MCP processes against a disposable room fixture. The test checks identical revisions, bounded discovery, source drift, path rejection, scope changes and policy revocation. The listing size and wall time are diagnostics. A matched comparison of two actual AI workers, verified fixes and cached and uncached token usage remains open.
