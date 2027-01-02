# Flow maps

A flow map shows where things come from, where they gather, what they turn into and what it is all for, and it runs. A map describes work or a game, never people. It has no totals or rankings per person.

There are two ways to make one:

- **As text**, in any message, post, page or note. It plays right there. Code: `frontend/src/lib/flow/`.
- **On a whiteboard**, drawn together. **Send to a channel** turns it into the text form. Code: `frontend/src/lib/whiteboard/flow*.ts`.

Both follow the same rules. `board.test.ts` runs the ready-made maps and 200 made-up ones through both and compares every round.

## The signs

Every part has one sign, the same in a text, on a whiteboard and on its buttons. They are the signs game designers draw economies with, from *Game Mechanics: Advanced Game Design* by Ernest Adams and Joris Dormans (2012).

| Part | Sign |
|---|---|
| Source | A triangle that points up. Its name stands above it, and how often in grey between the two |
| Store | A circle with the number in it, the name below. The one everything turns around is larger |
| Step | A triangle with a line across it. It points the way things run, and its price stands beside it |
| Chance, choice | A diamond. Its odds or its question stand beside it |
| Exit | A triangle that points down |
| Goal | A circle a little smaller than a store |
| Rule | A box with the rule in words |

Thin lines in the colour of the text, filled with the paper behind them. Dashed means not built yet. A line with a tip is a way for things, a dotted one only influences. Every thing that travels has its own colour and its own form: a dot, then a square, a triangle and a kite.

Nothing fills up, glows or has an icon in it. When something new needs a sign, look in the book first. `flow/signs.ts` has the forms, where a line meets them and how large they are; the page and the board both draw with it, and the board loads nothing else of the text maps for that.

## As text

A code block with the language `flow`:

````markdown
```flow
title: The rain barrel
length: 60 rounds

source Rain: 2 every 3 rounds
store Barrel: limit 12

Rain -> Barrel
Barrel -> Watering can: 4 water
Watering can -> Tomatoes
```
````

It works in channels, announcements, direct messages, groups, forum posts, wiki pages, the Reader, notes, Lore documents and the journal. The message itself is ordinary text: it is stored, encrypted, searched, edited and copied like any other, and an older app or the terminal shows the lines.

The words are English in every language of the app, like code, so a copied map always works. What a map shows comes in the reader's language. A line that makes no sense is named under the map, and the rest still plays. A line that starts with `#` or `//` is a remark for whoever reads the text; a name that starts like that goes in quotes.

### At the top

| Line | |
|---|---|
| `title: …`, `about: …` | Its name, and a sentence below it |
| `round: 10 min` | Gives the map a clock. Then `every 2 h`, `7 days`, `a month` (30 days) and times like `12:30` work. Without it a map counts rounds. A round may be longer than a day, but then there are no hours |
| `length: 14 days` | How long one run lasts |
| `day starts: 6:00` | When the day view begins |
| `cycle: fight, 20 rounds` | What goes round and round when it is not a day. `1 every fight` and a rule with `gets 3 a fight` count by it. `cycle: day, 24 rounds` says how long an hour is, too. On a map with a clock, opening hours and visits still come every day |
| `start as: Ordinary` | The kind of player that is chosen first |
| `show: map, chart` | Which views, in this order: `numbers`, `day`, `loop`, `map`, `chart`, `compare`. All that have something to show without it |
| `seed: 7` | Another run of luck |

### Parts

| Line | |
|---|---|
| `source Rain: 2 every 1-3 h` | Comes in by itself. Also `2 a week`, `once a month`, `every other day`, `chance 1 in 4`, `while cook or play`, `between 9:00 and 17:00` |
| `store Barrel: limit 12, start 3` | Collects. `while cook or play`: gives something away only then. `18 kinds`: a collection, where only doubles leave |
| `step Kitchen: takes 5 min` | Takes in what each link into it needs, gives out what each link out of it says |
| `chance Tip?` | Luck. The links out of it say how often: `Tip? -> Coins: 45%` or `1 in 6`. `1 in 6, 10 gems` gives ten for each one that wins |
| `choice What next?` | Somebody decides what to pay for. Readers can pick one, or let it go round |
| `rule Pace: when Coins gets 18 a day, slow Guests to 50%` | Watches a number. `over`, `under`, `has`, `gets … a day`, `gets under … a day`; then `slow`, `stop` or `open` |
| `exit Rent`, `goal New stall` | Leaves here; what it is all for |

Every part can also have `planned` (drawn dashed, and readers can leave it out), `at 2 3` (column and row) and `"small words below it"`. Give every part a place of its own, or none a place; on a narrow screen the map places them itself. Parts that are only used in a link need no line: the first is a source, the last a goal, one with shares a chance.

### Links

Things come whole: what a source gives, amounts, prices, starts and limits have no fractions, and a slider used for one of them goes in whole steps. Shares and the number in a rule may have them. `1,500`, `1 500` and `a dozen` are numbers, and `$5` as 5 $. How often can be said as `900 euros, once a month`, `2 pills twice a day`, `5 coins/day` or `1 every other hour`.

Beside a number stands a plain name. Words and signs that could change the number are none: `5 or less`, `the rest`, `5 coins twice`, `1M gold` and `5 (small)` are named as mistakes. A number that stands by itself still counts; with something stuck to it, as in `3M` or `~5`, it does not. A thing that is really called that goes in quotes: `2 "20-packs"`. This is on purpose, and new ways of saying a number should not be added: a map with a wrong number that nobody hears of is worse than a line that needs a second look.

Nothing is quicker than a round, so `every 5 min` needs a round of 5 minutes or less. A step, a visit and a row take whole rounds, and one that would be more than a tenth off is named. Times of the day go to the nearest round.

`A -> B: 5 coins` carries at most five a round. Without a number it carries one, and out of a source all that it gives. Into a step it is what the step needs; out of a choice it is the price, and `20 coins, first 5, then +10` makes it change; anywhere else a changing price is named as a mistake. In a chain such as `Rain -> Lands? -> Field: 80%` the share belongs to the part that is a chance. A share anywhere else is named as a mistake, and so is an arrow that can carry nothing, such as one out of a goal. `A ..> B: "helps"` is a dotted remark that does nothing; all of its line is words.

### For whoever looks at it

| Line | |
|---|---|
| `dial Price: 20 coins, 5-50` | A slider. `{Price}` puts it in an amount, a price, a share, a limit, a start or a rule, not in a time, a place or a number of kinds |
| `number coins a day: Coins per day` | A big number, asked for in digits. Also `days to 70 Coins`, `chance of 5 Coins`, `Coins at the end`, and `, as All day` for one kind of player |
| `chart Coins: Coins, marks New stall` | A line over time with a mark when something is reached |
| `doing cook: At the stove`, `player Quick: 12:30 Lunch = look 1, cook 5` | Kinds of players: when they come and what they do, in minutes |
| `row New song: every 1 h` | One more line in the day view |
| `loop One visit:` and `- Look (look) -> Serve "coins": who's here?` | What a player does, step by step |

What a reader changes is for them alone and is gone when they leave.

At most 12,000 characters, 60 parts, 160 lines on the map (links and what rules point at), 40 steps in a loop, 24 rows, 24 sliders and 250,000 rounds.

Anybody can write a map into a room, and nobody's page may stand still for it. So a run also has a limit for how much work it is (`FLOW_LIMITS.work`). It is counted in parts, links and rolls, never in seconds: a map that is too much ends at the same round for everybody and says so. `tape.test.ts` has maps made to be too much. At most five maps of one message are played, and 30 of a page; the rest stay lines.

## A round

`flow/text.ts` reads and writes the lines. How many and how often is read in `amount.ts`, which knows only a few forms and names the rest, and the writer asks it whether a line comes back as it was. `flow/engine.ts` has the rules at the top, `whiteboard/flowSim.ts` has the ones the board needs. The same map and the same seed always give the same run, on every device.

- All counts are read first, then everything moves at once. What arrives in a round can leave in the next one.
- What nobody takes from a source is not made.
- A step works when everything it needs is there and everything it gives fits.
- When there is too little for every link, it is shared evenly in whole things. What is left over goes one each in the order of the links, starting one link further every round. On a board that order is the link id.
- A full store takes nothing more. What leaves it in the same round counts as room.

A whole run is worked out before it is shown (`tape.ts`). Every view reads the same tape at the same moment, so they never disagree. For every step it has the counts and what moved to get there, and the two always add up. The big numbers and the shaded part of the chart are averages over many runs, worked out in short bites while the map plays (`stats.ts`). How many runs depends on the size of the map alone, never on the device.

## How it gets into a text

1. `fences.ts` recognises the block. It imports nothing, because every message list uses it.
2. A renderer turns the block into `<pre class="language-flow">`.
3. `use:flowMaps={{ html, mode }}` (`show.ts`) stands on the element with the text. It hides the `<pre>` and puts a sketch there: title, sentence, the longest way through. `mode: 'card'` shows one view at a time, `'page'` all of them below each other.
4. When somebody comes near, `FlowCard.svelte` is fetched and takes the place of the sketch. A room with a map in it costs no more than one without until then.

Without a connection the sketch stays and tries again after 5 seconds, 15 seconds and then every minute, or as soon as the line is back. Many browsers never ask again for a script whose import failed, so `load.ts` brings the files by plain requests first and imports them once all are there. A file that has not come after 90 seconds counts as lost. Only when the server says that a file is gone does the sketch say to reload Wabi, because then the page is older than the server. The page itself names them (`flow` and `flowWindows` in `scripts/first-visit-build.ts`).

A new place that shows text needs only the marker from step 2 and the action from step 3. Previews of one line use `flowsAsWords`, which gives the name of the map.

Nothing in a map is run as code or as HTML. Names are put on the page as text.

`make.ts` is the door for writing and sending: `openFlowMaker` (text with a live picture beside it), `makeFlowIn` for a plain text box, `openFlowSender` (the channel picker) and `sendFromBoard`. Sending to a forum makes a post, sending to a wiki makes a page. When the wiki has a map with the same name, the sender asks whether to put the new one in its place; the page keeps its history.

## On a whiteboard

Two element types with flat fields, saved in the board like every other element (`frontend/src/lib/whiteboard/elementTypes.ts`):

- `flow-node`: `role` (`source`, `store`, `step`, `exit`, `goal`), `label`, and `rate` (source), `start` and `limit` (store; `0` or missing is no limit).
- `flow-link`: `fromId`, `toId`, `amount` per round, `resource` (what it is, free text).

How a part looks is never saved. `flowSpots` works it out: the sign stands in the middle of the box that is stored, a step points the way its links run, and the name goes where no line runs. Boards from before January 2027, when a part was a card with an icon, keep their places, sizes and links. `flowLook` adds the numbers of the moment and the colour of the paper, which decides between dark and light ink.

Where a link is drawn is never saved either. `placeFlowLinks` works it out from the two parts whenever the board is drawn, hit or exported, so moving a part changes nothing about its links. The place a link has in the file is only a point inside its first part, for apps that do not know links. Deleting a part deletes its links in the same undo step. Copied links join the copied parts. A link whose part is gone (deleted by somebody else at the same moment, or while offline) stays in the file, is not drawn and does nothing.

Hints: *Leads nowhere* is a part with no way to a goal or an exit. *Piling up* is a store that grew in each of the last ten rounds.

What is sent to a channel is the chosen parts, or the whole map when fewer than two are chosen. Only names, numbers and places go along: no ids, no names of who drew it, nothing else from the board.

### Playing together

`flowPlayer.ts`. The app of whoever pressed last works out the rounds and sends each one whole; the others only show it. Everybody who may draw can press; everybody else watches. When that app goes away the map stands still, and anybody who may draw can go on from there.

A run goes over the live connection as `{ "op": "flow:run", "turn", "id", "run" }` in `whiteboard:patch`. The server checks it like any drawing, puts on the name of the sender itself (`by`), passes it on and stores nothing. It says in `whiteboard:joined` that it can (`capability.flowRuns`); the app never sends a run to a server that does not. A run that stands still is sent again every four seconds for ten minutes, for people who open the board later.

A map in a message is not played together: everybody has their own run.

## Not there yet

- The whiteboard has only sources, stores, steps, exits and goals. Chance, choices, rules, dials, numbers and charts are text only, and a text map cannot be put back on a board.

## Left out on purpose

Real numbers from Wabi. They are a decision for the owner, and must never show anything about cards the viewer cannot open.
