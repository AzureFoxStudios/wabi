# A member's own computer (T3 bridge)

The program that a member runs on their computer after **Settings › My AI › Connect my computer**. It signs in
at Wabi and at T3 Code as an ordinary outside agent, tells Wabi what is left of the member's AI subscriptions,
carries out orders of an AI that the member chose, and makes the private chat with the computer a T3 Code thread.
What it may do is in [Connecting an AI to Wabi](../../docs/features/AI_CONNECTIONS.md#your-own-computer-coding-sessions-and-what-is-left-of-each-ai).

It posts a link to the T3 Code thread in Wabi when work starts, so that every task can be found again. An order can name an
effort (low, medium, high), and `!effort` in the private chat sets it there. If T3 Code refuses to set one, the work goes on and
the post says so.

The program itself is in `frontend/static/computer/`, because every Wabi server serves it from there. It has no
dependencies. Here are its tests:

| Test | Needs |
|---|---|
| `node --test unit-test.mjs dispatch-test.mjs chats-test.mjs` | nothing |
| `live-member-test.mjs` | an empty server with the built page, a separate T3 Code, Playwright. Two members, from the request to an order carried out by GPT |
| `live-dispatch-test.mjs` | an empty server and a separate T3 Code. The same with the owner's shared AIs |
| `live-test.mjs` | the same. The private chat |

- Sign-ins are in `~/.config/wabi-t3/state.json`, readable by the member only. The one at T3 Code lasts 30 days.
- Limits are read from T3 Code's own files (`~/.t3/caches`), so a T3 Code update can end them. They then read as unknown.
- Who can write as the member in Wabi can give the agent in the private chat orders, and read the member's other T3 Code
  chats there with `!chats` and `!open`. New threads are Supervised, and
  permissions are given in T3 Code only.
