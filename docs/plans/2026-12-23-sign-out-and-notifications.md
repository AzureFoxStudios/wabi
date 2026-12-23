# Signing out, notifications and small gaps around them

Date: 23 December 2026. Branch: `claude/sign-out-and-notifications`, on the audit branch's work. Not on `main`.

The tasks and their tests are in `docs/audits/evidence/2026-12-authz/results/round8-build-order.json`. This page says what the code already did, what is added, and what was chosen.

## In plain words

- **Sign out** in the web or desktop app now also ends the sign-in on the server. Other tabs that use the same sign-in end with it. Other devices stay signed in. If the server cannot be reached, the screen signs out anyway and says what is still signed in.
- **The notification switch** asks the server whether this device is really on its list. It reads "on" only when the answer is yes.
- **A staff password reset** is told to the member when they sign in, and the owner can read the list.
- **A report about your own message**, if a server lists it, shows its reason and status and nothing else.
- **Admin, Storage** says how many files are counted but not listed.
- **A bot** cannot register an encryption device.

## What was there already

| Part | On the server | In the app before this work |
|---|---|---|
| Ending one sign-in | `POST /api/auth/logout` ends it: refresh, sockets and push devices | never called it |
| Push for a cut-off device | `deliverable_subscriptions` skips and deletes it | the switch only looked at the browser |
| Staff password reset | recorded, sent as `staffPasswordReset` at sign-in, owner's list at `GET /api/admin/users/password-resets` | nothing |
| Report about your own message | left out of the list completely | hid the buttons, but would still draw the quote and the reporter |
| Files in private chats | counted in `hiddenPrivateFiles`, not listed | the number was not read |

## 1. Notifications

`POST /api/push/device-status` takes `{ endpoint }` and answers `{ registered, eligible }` for the signed-in account only.

- An address nobody registered and one that belongs to somebody else get the same answer. The code looks only at the caller's own list, so it cannot tell them apart.
- It changes nothing. A cut-off record is not deleted by asking; the next delivery still deletes it.
- A guest or bot gets `false, false`.
- The judging is the same function delivery uses (`judge_subscriptions`), so the two cannot disagree.

What the switch shows:

| The browser holds a subscription, and the server says | Switch | Note under it |
|---|---|---|
| listed | on | none |
| not listed | off | the server is not sending alerts to this device |
| not listed, and the account is a guest | off | none |
| does not know the route (an older server: 404 or 405) | on, as before | none |
| nothing usable (no network, refused, an error) | off | the server could not be asked |

The last row differs from the task record, which kept "on" for every unusable answer. The owner's rule is that "on" means the device really gets notifications, and a banned person's request is refused, so a refusal must not read "on". Only an older server keeps the old behaviour.

Nothing is posted by looking. Only turning the switch on posts a subscription.

## 2. Signing out

Order: capture the server address and the token, clear this screen, ask the browser to drop its push subscription (at most 5 seconds), then `POST /api/auth/logout` to the captured server (at most 10 seconds). If the page is closed while waiting, the request is sent at once and the browser finishes it.

If the server does not confirm, a message stays on the sign-in page, not a short toast: it is several sentences long and is the only place the person learns it. If they already signed in again, it is shown as a toast.

No token is kept for a later try. A stored token would be exactly what signing out should remove.

## 3 to 5. Screens

New pieces are small components in their own files. The reset notice shows after the "temporary password" dialog would, never both at once.

## 6. Bots and encryption devices

The refusal covers a bot key and also a bot account that signs in with a password: `is_bot` no longer waits on a lock, so the reason to leave that out is gone. Nothing about existing rooms or devices changes. A device a bot registered earlier stays stored; leaving it out of room keys is the separate task ai-4b.

`rotate_if_enabled` makes a new key only for a bot that is switched on, checked and written under one lock. Nothing calls it yet; it is for the keeper work.

## 7. A restored live checkpoint

No command turns such a copy into a serving server, and the server refuses to start from it. The smaller of the two choices in the record is taken: the refusal stays and now names the old sign-in key and what to do. A document test lists every source file that knows the marker, so a new path that lifts it cannot be added without meeting the rule: a new key and the sign-out marker first.

## Not changed

No stored WabiDB record, no encryption design, no owner setting, no access rule loosened.
