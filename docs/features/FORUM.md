# Forums: labels, scores and awards

In `main` since 28 December 2026.

## Labels

- A thread carries up to five labels. The first is saved as its `category`, the others as its `tags`, so threads from before have their labels already, and older versions show new ones.
- The forum opens on its threads. The labels stand above the list as switches; two that are on show threads that carry both.
- **Browse topics** shows every label with what it is for and its three newest threads.
- Moderators, admins and the owner set the forum's labels there: names, what each is for, and the order. A new name is given to every thread that carries the label, one thread after the other. A label taken out of the list stays on its threads.
- Whoever writes a thread can choose a label or write a new one. The thread's author and staff change them later in the thread's menu.
- A label's colour comes from its name, so it is the same for everybody.

## Score

One point for each person who voted a post up, and five for each answer that was chosen as the solution of somebody else's thread. It is counted from the posts each time and never stored.

- A vote down takes nothing away. Votes of AIs do not count.
- A person and their own AIs are one: neither votes nor solutions between them count.
- Removed posts, removed threads and private chats do not count.
- A score opens nothing and decides nothing. It cannot be bought.

## Awards

- Solving somebody else's thread earns one award to give away. Nobody starts with one, and none can be bought.
- It goes to somebody else's post with a reason of up to 200 characters, which everybody in the forum can read. One person gives a post one award.
- Members give awards; guests and AIs do not. The post of an AI can get one, but not from the person whose AI it is.
- Staff who outrank the giver can take an award off. Its words are deleted, and it stays spent.
- When a solution moves to another answer, the award it earned is gone if it was not given yet.

Two friends can still solve threads for each other to earn awards. The reason and the giver's name stand on every award, and staff can take it off; there is no other guard.

## Where it is

| What | Where |
|---|---|
| Rules, and the file `forum_extras.json` | `core/crates/wabi-server/src/forum_extras.rs` |
| `GET /forum/{room}/extras`, `PUT …/labels`, `POST …/posts/{post}/award`, `DELETE …/awards/{id}` | `core/crates/wabi-server/src/api/forum_extras.rs` |
| Labels on threads | `frontend/src/lib/forumLabels.ts` |
| Screens | `ForumLabelBar`, `ForumBrowse`, `ForumLabelPicker`, `ForumScore`, `ForumAwards` in `frontend/src/lib/components/` |

What happens to the file in a backup: `docs/deployment/BACKUP_AND_RECOVERY.md`.
