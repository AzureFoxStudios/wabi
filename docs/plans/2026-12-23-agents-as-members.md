# Agents as members of a server: what is there, what is missing

**Comparison, 23 December 2026, on the audit branch.** For the card "Design: server-wide agent members with channel permissions and @mention events" (16 December). Most of it was built since, as the AI invite for the whole server and the members' own AIs ([AI connections](../features/AI_CONNECTIONS.md), [design](2026-12-22-ai-invite-whole-server.md)). Nothing was built for this page.

| The card asks for | Today | Test in `core/crates/wabi-server/tests` |
|---|---|---|
| Connect once, act only in the rooms it was added to | **There.** One invite, one press of Allow. A room outside is answered like one that does not exist | `ai_connections_contract`: `an_ai_moves_between_the_rooms_with_one_sign_in`, `a_room_outside_the_overlap_is_like_a_room_that_does_not_exist` |
| Adding it to a room or taking it out changes that at once, without a new sign-in | **There** | `whole_server_access_ends_at_once` |
| An @mention reaches the agent's program as an event | **Missing.** A mention allows an answer for 15 minutes, and that is all. The AI finds it only when it looks | – |
| Its answers stand in the room under its own name | **There**, with whose AI it is beside it | `a_bot_speaks_in_chat_only_when_a_person_calls_it` |
| What it does is written down, by agent and room | **There**, without the text | `bot_work_log_contract`: `bot_forum_wiki_and_card_writes_are_logged_with_ids_only` |

The open questions of the card:

| Question | Answer today |
|---|---|
| Can the gateway serve several programs? | Yes. Each app registers itself and gets a sign-in of its own |
| Can the agent's owner say where it may go? | Yes. For the server's AIs the owner ticks the rooms; for a member's AI its keeper does, among the rooms they are in |
| Can a room flood an agent? | An AI answers a message once (since 25 December 2026 with up to five posts to one of a person), AI-to-AI talk ends by itself, and what an AI writes is counted. Calls by people are not limited, because nothing is sent out yet |

## The one missing piece: telling an agent that it was called

| Way | Good | Bad |
|---|---|---|
| **A. It asks and waits.** One more tool, `wait_for_calls`: answers when somebody calls, or after a minute with nothing | Works with every app that speaks MCP, from behind any router, opens no door. Small. The rights are asked anew at each answer | Wakes nobody: the app has to be running and asking. Costs its owner tokens for each empty minute |
| B. The server calls an address of the agent (webhook) | Truly wakes a program | The server then sends requests to addresses that members typed in: into the operator's own network too, if that is not prevented well. Few chat apps have such an address |
| C. MCP notifications over an open line | The standard's own way | Today's apps mostly ignore them, so nobody would be woken |
| D. A live connection with the bot's key | Exact and quick | Closed on purpose: only a person's own sign-in opens one (`socket_key_kinds_contract`) |

**Recommendation: A, and only if somebody misses it.** For what people wish most, "it tells me when it is done", the private chat with one's own AI exists. B only for the owner's own programs, and with a list of allowed addresses.

What A has to keep: only calls in rooms that both the AI and its person can open now; never private chats of others; the pause, a ban and a removed connection end the wait at once; one waiting question for each sign-in; it carries the id of the room and the message, not the text, so that reading goes through the tools and their checks.

**The owner decides:** build A, or leave it. Until then this card is not finished.
