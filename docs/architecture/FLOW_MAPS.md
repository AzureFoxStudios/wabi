# Flow maps

Diagrams on the whiteboard that can be played: where things come from, where they wait, what turns them into something else, and where they end. A map describes work, never people. It has no totals or rankings per person.

## Parts and links

Two element types with flat fields, saved in the board like every other element (`frontend/src/lib/whiteboard/elementTypes.ts`):

- `flow-node`: `role` (`source`, `store`, `step`, `exit`, `goal`), `label`, and `rate` (source), `start` and `limit` (store; `0` or missing is no limit).
- `flow-link`: `fromId`, `toId`, `amount` per round, `resource` (what it is, free text).

Where a link is drawn is never saved. `placeFlowLinks` works it out from the two parts whenever the board is drawn, hit or exported, so moving a part changes nothing about its links. The place a link has in the file is only a point inside its first part, for apps that do not know links. Deleting a part deletes its links in the same undo step. Copied links join the copied parts. A link whose part is gone (deleted by somebody else at the same moment, or while offline) stays in the file, is not drawn and does nothing.

## A round

`flowSim.ts` has the rules: `step(map, state)` gives the next state, with no Svelte and no canvas. The same map and state always give the same result, in any order of the elements.

- All counts are read first, then everything moves at once. What arrives in a round can leave in the next one.
- A source makes up to its rate. What no link takes is not made.
- A step collects what each link into it needs, and works once a round when all of it is there and everything it gives fits.
- When there is too little for every link, it is shared evenly in whole things. What is left over goes one each in link id order, starting one link further every round.
- A full store takes nothing more. What leaves it in the same round counts as room.

Hints: *Leads nowhere* is a part with no way to a goal or an exit. *Piling up* is a store that grew in each of the last ten rounds.

## Playing together

`flowPlayer.ts`. The app of whoever pressed last works out the rounds and sends each one whole; the others only show it. Everybody who may draw can press; everybody else watches. When that app goes away the map stands still, and anybody who may draw can go on from there.

A run goes over the live connection as `{ "op": "flow:run", "turn", "id", "run" }` in `whiteboard:patch`. The server checks it like any drawing, puts on the name of the sender itself (`by`), passes it on and stores nothing. It says in `whiteboard:joined` that it can (`capability.flowRuns`); the app never sends a run to a server that does not. A run that stands still is sent again every four seconds for ten minutes, for people who open the board later.

## Left out on purpose

Chance, conditions, charts, running a map hundreds of times, and real numbers from Wabi. Real numbers are a decision for the owner, and must never show anything about cards the viewer cannot open.
