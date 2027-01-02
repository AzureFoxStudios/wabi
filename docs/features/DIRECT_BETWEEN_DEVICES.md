# Straight from device to device

Two things in a private chat between two people can go from one device to the other: a file, of which the server then keeps no copy, and a text chat while the server is down. Both show each person the other's IP address.

## A file

Live since 2 January 2027. The paper clip of a 1:1 DM has "Send straight to *name*" under "Upload file". The file goes from one device to the other over a WebRTC data channel, and no copy of it stays on the server.
- **When it works:** both people are online, the other one is neither a bot nor a guest, and the web engine has WebRTC. Otherwise the row is grey and says why. Each person chooses who may offer them a file (accepted friends at first); whoever may not is told to upload it instead.
- **The question:** the other person sees who it is from and how big it is, and says yes or no. Nothing connects before that, unless they turned asking off, for one person or for everybody. A file above 500 MB always asks. After its line on the screen is gone, an offer is found under Transfers: on the rail of a computer, on a phone in the Workspaces sheet and in the menu of the chat. The app shows at most 100 offers at a time and 50 from one person, and refuses the others.
- **What arrives:** a file counts as complete for the sender when the other device says that it has all of it. There it stays in its row until it is saved or the row goes, so a closed save window or a browser that said no does not cost it. Closing the page does. A file that a browser was asked to save can be saved once more; above 1 GB the oldest of those go. In the Android app Save opens the share sheet.
- **What the server sees:** who offers whom a file, when and how big, and the connection details with network addresses. It gets the file's name only in a chat that it can read anyway. See "Direct person-to-person transfers" in the [security model](../SECURITY-MODEL.md).
- **What it reveals:** each person sees the other's IP address. The sender's goes out with the question, before anybody has answered; the other one's goes back with the yes. Both are told where they decide.
- **Limits:** an offer waits ten minutes, and ends earlier when one of the two is gone for half a minute. Closing the page ends what runs, and a file that was cut off starts from the beginning. It does not become part of the conversation. Two people behind two home routers need the STUN or the relay that a 1:1 call needs ([With no STUN or TURN](../deployment/TURN_SETUP.md#with-no-stun-or-turn)). Without either it only works in the same network: the sender's row says so while it waits, and so do both rows when the devices found no way. The row in the menu knows it only after the first file since the page was loaded. A chat in a window of its own has no such row: the main window does it, and gets the offers.
- **Verification:** unit tests, and two people in Chromium on one machine. Two real networks, a TURN relay, phones, Firefox, Safari and the desktop apps are not tried.

## A text chat while the server is down

Built on 1 December 2026, live. A 1:1 DM that uses experimental encryption offers "Talk directly" once the server has been unreachable for a few seconds.
- **How it connects:** the two people swap two short codes by hand (a text message, another messenger, or by showing them). Each code is signed with the device key the other app already pinned. The apps then connect over a WebRTC data channel.
- **Encryption:** an extra ML-KEM-768 layer is added inside the connection when both browsers support it. The bundled Chromium 158 does; Firefox has it behind a setting; Safari is unknown.
- **What is kept:** text only and nothing saved. The chat is not added to the conversation when the server returns.
- **What it reveals:** connecting shows each person the other's IP address, and the dialog says so.
- **Not covered:** group DMs, the Linux desktop app (no WebRTC), and QR scanning.
- **Verification:** unit tests, plus a two-account headful Chromium smoke that stops a disposable Authority. Two real networks, NAT traversal without TURN, phones, other browsers and the desktop apps are not verified.

See the [design](../plans/2026-12-01-direct-dm-when-server-down.md) and the [encryption research](../research/2026-12-01-encryption-baseline-rsa-signal-matrix.md).
