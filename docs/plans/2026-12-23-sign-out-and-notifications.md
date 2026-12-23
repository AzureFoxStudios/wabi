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
| nothing usable (no network, refused, an error) | off, and it cannot be pressed | the server could not be asked, with "Check again" |

The last row differs from the task record, which kept "on" for every unusable answer. The owner's rule is that "on" means the device really gets notifications, and a banned person's request is refused, so a refusal must not read "on". Only an older server keeps the old behaviour.

Switching off while the server cannot be told no longer promises that nothing arrives: it says that alerts may still come.

Nothing is posted by looking. Only turning the switch on posts a subscription.

## 2. Signing out

Order: capture the server address and the token, clear this screen, ask the browser to drop its push subscription (at most 5 seconds), then `POST /api/auth/logout` to the captured server (at most 10 seconds). If the page is closed while waiting, the request is sent at once and the browser finishes it.

If the server does not confirm, a message stays on the sign-in page, not a short toast: it is several sentences long and is the only place the person learns it. If they already signed in again, it is shown as a toast.

The task's text said that other open tabs stay signed in. In the real browser that was not so: every tab of the browser forgets the sign-in at once. What can remain is the sign-in on the server, and notifications to this device, so the message says that.

Trying it also showed two older faults, repaired here. A second tab lost its stored sign-in but kept a dead screen; it now goes to the sign-in page and says why. And the forgetting did not look at whose sign-in a tab used, so in a browser two people share, one person's sign-out broke the other's tab. It now concerns only tabs of the same sign-in.

The independent review went further and showed three more ways in which people who share a browser got in each other's way, all repaired:

- A tab that renewed its sign-in (every 15 minutes) took over the sign-in the browser remembers, also when that was somebody else's. Signing out would then have ended the other person's sign-in. A remembered sign-in is now used only by a tab of the same sign-in.
- Joining as a guest, or a sign-in that ended elsewhere, told every tab to forget. A tab without a sign-in now tells nobody.
- Signing out wiped the remembered sign-in, name and account number of whoever they belonged to. Only one's own go now, and the tab that signed out does not turn into the other person.

What stays as it was: signing in anew replaces what the browser remembers, whoever that was.

A chat in a window of its own goes to the sign-in page as well. "My Planner" on its own page stays open, because it needs no account.

No token is kept for a later try. A stored token would be exactly what signing out should remove.

## 3 to 5. Screens

New pieces are small components in their own files. The reset notice shows after the "temporary password" dialog would, never both at once.

## 6. Bots and encryption devices

The refusal covers a bot key. A bot account that shows an account token instead is refused earlier, for every route; a test pins that. Nothing about existing rooms or devices changes. A device a bot registered earlier stays stored; leaving it out of room keys is the separate task ai-4b.

`rotate_if_enabled` makes a new key only for a bot that is switched on, checked and written under one lock. Nothing calls it yet; it is for the keeper work.

## 7. A restored live checkpoint

No command turns such a copy into a serving server, and the server refuses to start from it. The smaller of the two choices in the record is taken: the refusal stays and now names the old sign-in key and what to do. A document test lists every source file that knows the marker, so a new path that lifts it cannot be added without meeting the rule: a new key and the sign-out marker first.

## Tested

Server: the whole test suite in the sandbox, 2073 passed, 13 failed, all 13 the known sandbox-only ones. Terminal client: 36 passed. Frontend: 4180 passed; one file cannot load because the package `xlsx` cannot be downloaded here. The desktop restore code: 21 passed, compiled on its own, not as part of the desktop app. In Chromium, at 1280, 390 and 320 pixels and in three languages: `sign-out-browser-smoke.mjs`, `notification-switch-browser-smoke.mjs` and `staff-notices-browser-smoke.mjs` in `frontend/scripts`.

Not tried: a real push message, a phone, the built desktop app, and the Spanish and Thai texts with a native speaker.

## Not changed

No stored WabiDB record, no encryption design, no owner setting, no access rule loosened.
