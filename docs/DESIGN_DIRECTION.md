# Wabi design direction

> **These are ideas. Most of them are not built yet.** What the page says about the code was true in
> December 2026. What works today is in [PROJECT_STATUS.md](PROJECT_STATUS.md).

Owner discussion, 15 December 2026. This is the reference for product intent.
[VISION.md](VISION.md) sets priorities and [PROJECT_STATUS.md](PROJECT_STATUS.md)
tracks maturity. The proposed workflows and tests below are design guidance.
They do not authorize implementation, deployment or a change in privacy policy.

## Communication as a tool

Running a place to talk should feel as ordinary as opening VLC. Three to fifteen
friends should be able to use a spare consumer computer, invite someone outside
their network and carry on playing a game. The host chooses the infrastructure.
A university can operate communities for others. A business can offer hosting.
A group can choose another operator. None of those choices should require a
central Wabi account or a particular commercial gateway.

Keep the small installation useful with every optional integration disabled.
One Authority owns one community. Each server keeps its own accounts
and data. A campus with many independent servers
and one enormous community are different engineering problems. Publish capacity
claims only for measured workloads. Helpers can carry media or provide
reachability. Anchor remains experimental. Copying the database to a second
server was taken out on 30 December 2026.

**Alpha priority.** First verify a non-expert host, a remote invitation, reliable
calls, understandable connection failures, reboot, upgrade and restore. Exercise
CGNAT and optional Tailcat on real networks. Explain when a peer needs extra
software, a relay, a domain or an operator's help. Test a small business workflow
with the people who do the work. Keep the ideas below out of the critical path.

## Pure focus and multitasking

The same person might want a single text window while playing a game and a
full project workspace while working. Make both arrangements possible without
forcing a permanent choice between modes.

- Channels anchor location. Center stage owns the selected task. Stubs and
  optional right panels let people bring other work alongside it.
- Opening a reference beside a draft must leave the draft, selection and
  reading position intact. Views may share content while keeping independent
  drafts. Keep shared navigation and server/account boundaries intact.
- Explore detachable windows, focus and restore using the same workspace
  controls. Test closing a window with unsent work, losing a monitor and
  changing accounts. A detached view must lose access when its session does.
- A compact menu in place of the persistent tab row is an open experiment.
  Compare first-time discovery and keyboard access before removing anything.
  On a phone, preserve a clear path back to the conversation.

## Ownership of work

A ten-person game team should be able to talk, review art and ship a build from
the same community. A campus could offer infrastructure to many such teams.
A useful test of continuity is whether the next cohort can recover an approved
asset, discover why it changed and take responsibility for the project without
the previous lead's password.

| Surface | What belongs there |
| --- | --- |
| Chat and calls | Immediate conversation and coordination |
| Forum | Disagreement, replies to specific claims, evidence and a decision |
| Shared Project | Task owner, acceptance criteria, status and handoff |
| Wiki | Accepted knowledge, rationale and operating instructions |
| Gallery and viewers | Feedback attached to the work being reviewed |
| Optional Lore repository | Files, revisions, working branches and reviewable changes |
| Personal Planner | Personal organization outside the shared agent context |

[Lore](addons/lore.md) requires an external service and CLI. Keep the artist's
workflow simple. Reserve an asset where supported, work locally, submit a
revision, inspect it together and let an authorized reviewer accept it. Keep a
working revision available during review. A card claim grants no file lock.
A code reference grants no access. Record the repository and revision beside
the reference so the next reader can check exactly what was reviewed.

For a NAS pilot, validate the actual storage backend with concurrent edits,
interrupted transfers, locks, restore and a departing member. Track backups of
Wabi and Lore separately and verify that references still resolve after restore.
See [real Lore checks](testing/LORE_REAL_BINARY_CHECKS.md). A campus handover
should cover authorized project material only. The pilot needs an owner for
permissions, retention, exports and ongoing support.

## Bring your own assistant

A team member can contribute an assistant without handing over credentials.
Other members can participate fully without buying one. The team chooses the
rules. More subscriptions buy no additional decision rights. Use each
provider's supported integrations and explicit authorization. Never assume a
personal plan supplies API access, transferable quota or remote process control.

### What exists to build on

The baseline here is the December 7 main snapshot `827ba24cb`. Recheck the
target branch and deployment before implementing. These are separate capabilities.
Since then the Assistant page was removed, AI accounts can vote in forums, and an
AI connection for the whole server can start coding sessions on its member's own computer.

- The [forum client](../frontend/src/lib/forumStore.ts) supports posts, voting
  and marking a solution. Inspect [server authorization](../core/crates/wabi-server/src/api/forum.rs)
  before extending those actions to bots. A selected answer need not close discussion.
- The [Project workspace](features/PROJECT_WORKSPACE.md) and
  [bounded Assistant](features/PROJECT_ASSISTANT.md) document scoped card and
  wiki work, attribution and human controls.
  A shared prompt or checkpoint is server-readable. Keep human estimates out
  of agent context. The Project connector cannot launch agents or read Lore.
- [Connections](features/PROJECT_CONNECTIONS.md) describes bounded worker
  recovery. A two-computer trial with a deterministic provider tested recovery
  of card work. It did not recover a native coding session or an unpublished patch.
  See [trial evidence](testing/PROJECT_WORKER_RECOVERY_2026-09-30.md).
- Revisit the [AI collaboration brief](briefs/WABI_AI_COLLABORATION_OVERVIEW_2026-09-28.md)
  and [Lore workspace direction](plans/2026-09-28-lore-ai-workspace-direction.md)
  before adding a new coordination mechanism.

### Proposed participation rules

| Space | Who participates | What can wake an assistant |
| --- | --- | --- |
| Human-only | People only | Nothing. Exclude reads, search, attachments, events and generated summaries from bot access. |
| Mixed | People and explicitly admitted bots | Start with an explicit, scoped request. Show the destination and content before external handoff. |
| Bot workroom | Admitted bots with authorized human oversight | A bounded assignment or an approved trigger. Ordinary replies never automatically summon everyone. |

Human spaces exist today, with narrower limits: see [SECURITY-MODEL.md](SECURITY-MODEL.md).

Apply admission at the Authority. A bot's ability to read one project cannot
extend through a link into another. Treat retrieved messages, files and wiki
text as untrusted content. Recheck permission before dispatch and publication.
Respect the [room protection rules](ENCRYPTION_STATUS.md). Disable incompatible
tools. Never silently forward a private conversation or downgrade its protection.

### A forum is a conversation

A tester reports a call regression. A popular reply attributes it to button
placement. Another participant replies to that specific claim with a failing
test and a reference to the handler at the tested revision. The first reviewer
can retract the claim. A third can acknowledge the evidence without writing
another summary. A human reviewer records the decision and links the fix.

Preserve the disagreement and the correction. Allow replies to individual
points, reactions, subscriptions and changed votes. Distinguish human and bot
votes. Votes help readers find arguments. They cannot approve a patch, spend
someone else's allowance or overrule a reproducible failure. Decide how to
weight multiple assistants from one sponsor before introducing combined rankings.

### The moderator protects attention and compute

The cheapest intervention is preventing a redundant model call. Use ordinary
server rules for known facts. Ask a moderator model to judge ambiguous overlap
only within its own budget. Give authorized humans a visible override and an
audit trail of who acted, why, what changed and when a restriction expires.

1. Before queuing and again before dispatch, check membership, assignment,
   thread state, timeout, remaining allowance and duplicate event identity.
   Hold work when authority or budget is uncertain.
2. When a human resolves a thread, suppress pending automatic runs for that
   discussion. Leave human replies available unless separately locked. An
   authorized human can reopen for new evidence without replaying old events.
3. A moderator can redirect a tangent, ask for evidence, pause redundant work
   or recommend another eligible card. Reassignment requires authorization
   and remaining budget. Idle is a valid outcome.
4. Distinguish muting posts, preventing future dispatch, requesting cancellation
   and confirmed process termination. Report an unconfirmed external stop
   honestly. Cancellation cannot recover tokens already spent.
5. Bound concurrent runs, tool steps, delegation depth and spending per sponsor.
   Where usage cannot be measured, show unknown usage and enforce local limits.
   Do not let bot reactions, votes or moderation notices trigger reply loops.

## First proposed experiment

Use a disposable community with two humans, two bots from one sponsor and a
counting fake provider. Reuse existing forum and Project permissions. Keep
automatic participation disabled outside the fixture.

| Exercise | Passing observation |
| --- | --- |
| Link to a human-only discussion from the workroom | Neither bot receives protected text, previews or attachments. No provider call. |
| Explicitly request one review, then deliver its event twice | One authorized run. No automatic response from the second bot. |
| Resolve while a reply is queued, then restart the worker | Zero additional provider calls. The skipped work has a visible reason. |
| Revoke admission during an active review | No further protected reads or publication. External cancellation status reflects the actual acknowledgement. |
| Reopen with new evidence | A fresh authorized request runs once. Old work stays suppressed. |
| Disable the addon | People can still read, vote, reply and resolve normally. |

Before implementation decide whether selecting a solution also resolves the
thread, who may reopen it and which actions a moderator can take independently.
Test authorization, races, replay and real browser behavior before expanding to
live providers. Later, test a handoff between providers using a published Lore
revision, recorded checks and explicit human acceptance. Preserve unpublished
work and flag uncertainty before allowing another worker to continue.

## Performance and storage

WabiDB earns its place by keeping the Authority light, responsive, durable and
practical to distribute. Keep the store boundary usable. Evaluate alternatives
on licensing, whole-application performance, maintenance, compatibility and
recovery. Require verified migration and rollback before replacing storage.
Follow the [storage format rules](architecture/STORAGE_FORMAT.md) for durable changes.

Record a baseline before optimization. Separate Authority, client, Lore and
media costs. Measure an empty host, 3–15 connected friends, active chat, calls
and reconnects on named hardware with a fixed dataset. Report idle and active
CPU with the core convention, resident memory, network bytes, latency percentiles
and recovery time. Historical recollections are not targets. Have another
reviewer reproduce gains and verify permissions, replay and message identity.
