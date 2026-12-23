# Phones: pictures, and sharing with other apps

Status: on the audit branch only. Tried in Chromium at phone width; **not tried on a phone**.
The Android app is built by GitHub ("Native Mobile Build").

## How it works

**Pictures and videos.** On a phone the attach sheet starts with *Photos and videos*. It opens the
phone's own picker: a grid, several at once, in the order they are picked, and Wabi only gets what is
chosen. *Upload file* (any file) and *Take photo* stay beside it. What is picked goes through the same
preview, limits and upload as before.

**Into Wabi.** The installed web app and the Android app appear in the share menu of other apps, for
text, links, pictures, videos and files.

1. The service worker (`receiveShare` in `frontend/static/sw.js`) or `PhoneSharePlugin.kt` keeps the
   item on the device. The server does not see it.
2. `SharedInDialog.svelte` shows it: words can be edited, files taken out, and a room must be chosen.
   Before a sign-in the page says that something waits.
3. *Continue in room* puts it into that room's message box as a draft. The person sends it there. So
   the room's privacy line, encryption, size limits and guest rules are the ones that always apply.

It is deleted when the person cancels, when the message box has it, when somebody signs out by hand,
and after a day. Once an account has seen it, no other account on that device gets it. If the person
leaves the room before the message box has everything, the question comes back. When it could not be kept, the app says that it was lost.

**Out of Wabi.** *Share to another app* in a message's menu, and the share key of the picture viewer,
give the words, the outside address or the file itself to the phone's share sheet. A file address of
the server never goes out; in words it is replaced by the address of the message. Where there is no share sheet, the file is saved or the words are copied,
and the app says so.

## Chosen by the agent; the owner can change it

- No row of recent pictures inside Wabi. A web app cannot have it, and in the Android app it would need
  permission to read all pictures. The phone's own picker shows them and needs no permission.
- Sending takes two steps: choose the room, then send in the room.
- Kept for one day, at most five shares, at most 20 files in one share, 1 GB for one file.
- A share that is not sent is thrown away when somebody signs out by hand.
- Planning and Lore rooms are not offered: they do not open on a message box.
- In the Android app, another app that stops answering for 30 seconds is given up, and 200 MB stay free.
- Shared words that begin with `/` get a `>` in front, so they are never a command.
- A picture or file of an encrypted private chat can be shared out from the message menu, as it can
  be downloaded: it is the person's own press. The picture viewer offers no sharing for those.
- A message still takes 8 pictures. What does not fit was left out in silence; now it is said.

## What to try on a real phone

1. **Android, web app:** install Wabi again from Chrome's menu (an app installed before this may take a
   day to appear in share menus). In the photo app choose three pictures, *Share*, *Wabi*.
2. Share a web page from Chrome, and a PDF from the file app.
3. Sign out, share a picture, sign in: the question about the room must come up.
4. Share something and press *Cancel*; close and open Wabi: it must be gone.
5. In a room: paper clip, *Photos and videos*: is it a grid, can several be chosen, is the order right?
   Close it without choosing; open it again.
6. Press long on a message with a picture, *Share to another app*, send it to yourself in another app.
   Then a large video: Wabi may ask for one more press.
7. **During a call**, share something into the web app. The browser opens the page anew for a share, so
   the call will probably end. In the Android app it should go on.
8. **Android app** (from GitHub's build): repeat 1 to 6. Also share while Wabi is closed completely.
9. **iPhone:** *Photos and videos* and *Share to another app* should work. iPhones do not let web apps
   receive shares, so Wabi is not in the share menu there.
