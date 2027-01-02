# Whiteboards

Everybody who may draw in a room draws on the same board. Who that is: [the security model](../SECURITY-MODEL.md#whiteboards-who-may-draw). How the parts of a flow map work: [flow maps](../architecture/FLOW_MAPS.md).

**State:** live. Tried in Chromium with made-up accounts. Not tried with a real pen.

## Saving

- What is drawn while the connection is gone stays as long as the page is open. It is saved, beside what others drew, when the connection is back. A slow save is waited for, and what was erased meanwhile stays erased. The board says what is not saved yet.
- A server keeps 2 MB of a board, and the board says when it is 80 and 95 percent full. What no longer fits, or what the server does not take from somebody, stays on that person's page and is not shown to the others. Closing the page asks first; the desktop app and a web app on an iPhone's home screen close without asking.
- A paint layer is saved with all its strokes, not only the last, also when two people paint on it and one of them leaves the board or loses the connection for a moment.
- Where somebody looks, the layer they draw on and what they selected stay theirs when others save.
- A line keeps the points that shape it and no more: about a tenth of what it took before with a mouse or a finger, about a fifth with made-up pen pressure. Lines from before keep their size until somebody moves, sizes or copies them.

## Undo and deleting

- Undo takes back only what the person did on this page, drawn or painted, the last thing first. What somebody else changed since stays, unless it is on a thing that goes: taking back a box takes it as it is now.
- Undo lasts until the page is reloaded or another board is opened. There is no history of a board to go back to.
- Deleting a layer deletes what is on it, and undo brings the layer back with all of it, also what others drew there. What somebody drew on it in the same moment stays, under everything else, and is on the layer again when it comes back.
- What was just painted on a paint layer goes with the layer, and comes back with it as long as whoever painted it still has the board open.
- What somebody erased before its maker had saved it stays erased, unless the maker was without a connection for more than ten minutes.

## Turning, copying, backups

- Boxes, text, formulas and pictures can be turned.
- What is selected can be copied to another board, where pictures get files of their own.
- A board can be saved as a picture, or only what is selected, and as a backup with its pictures in it. Loading a backup adds what is missing and leaves alone what is there; only an empty board takes the backup's color too. It says so beforehand when it doesn't fit. Layers that were painted come back as pictures of their last state, without steps to take back.

## A tab from an older version

Everybody should reload the app after an update, because an old tab can lose things. One from before the update of 26 December 2026 stores only its own last stroke of a paint layer, and what others painted there can be lost. An old tab also jumps to where the others are looking, shows turned things upright (the angle stays stored), and doesn't show flow maps, so somebody can erase one there without seeing it. Undo brings it back.
