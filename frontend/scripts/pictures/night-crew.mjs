// What is in the demo world: Night Crew, eight friends who play together at night and build a game called
// Driftwood on the side. Everybody and everything in here is made up. How it gets into the server is in world.mjs.
//
// It is the same for every picture, so the steps of a picture can count on it. Change it like a stage set:
// add what a new screen needs, and leave alone what pictures already show.

const ART = '../../src/styles/looks/art/', PALS = '../../static/stickers/parcel-pals/';

/**
 * Mira runs the server and Nora helps. The pictures are taken as Theo, a normal member, unless the steps say otherwise.
 * `face`: a drawing of ours, the square to cut out of it (left, top, side) and a colour behind it.
 */
export const PEOPLE = {
	mira: { name: 'Mira', color: '#98d8c8', status: 'fixing the server, again', bio: 'Runs this place. Do not unplug the box in the hallway.', face: [`${PALS}tea-still.webp`, null, '#1f6f63'] },
	theo: { name: 'Theo Park', color: '#edba89', status: 'one more run', bio: 'Co-op games, bikes, bad timing.', face: [`${ART}space.webp`, [1314, 407, 560]] },
	nora: { name: 'Nora Ellis', color: '#c0b0e8', status: 'here till 11', bio: 'Ask me about house rules. All of them.', face: [`${ART}longcat.webp`, [1520, 205, 330]] },
	jun: { name: 'Jun Sato', color: '#9bbddb', status: '', bio: 'Makes the raft float. Mostly.', face: [`${ART}pixel.webp`, [491, 201, 700]] },
	amara: { name: 'Amara Okafor', color: '#e5a9ad', status: 'loud keyboard, sorry', bio: 'Sound, music, and the loud keyboard.', face: [`${ART}diamonds.webp`, [1409, 485, 500]] },
	leo: { name: 'Leo Martin', color: '#bdd19b', status: '', bio: 'Brings chips.', gone: true },
	sofia: { name: 'Sofia Reyes', color: '#dfc98f', status: 'drawing', bio: 'Draws everything you see in Driftwood.', face: [`${ART}riso.webp`, [1360, 22, 560]] },
	iris: { name: 'Iris Wong', color: '#a7c8cf', status: 'back later', bio: 'Levels, maps, traps.', face: [`${ART}sakura.webp`, [0, 60, 420]], away: true }
};

export const SERVER = {
	displayName: 'Night Crew',
	tagline: 'Eight friends, one raft',
	deskWelcomeText: 'Say hi in general. Game night is Friday. The raft leaves without you.'
};

/** Drawings of ours that stand for theirs: the name people see, and the file. */
export const DRAWINGS = {
	tower: ['the-tower.webp', `${ART}spire.webp`],
	storm: ['storm-chart.webp', `${ART}storm.webp`],
	lanterns: ['lantern-lake.webp', `${ART}krathong.webp`],
	fair: ['fair-after-dark.webp', `${ART}nganwat.webp`],
	forest: ['second-island.webp', `${ART}forest.webp`],
	spring: ['spring-level.webp', `${ART}sakura.webp`],
	cat: ['cat-that-did-not-fit.webp', `${ART}longcat.webp`],
	poster: ['poster-test.webp', `${ART}riso.webp`],
	whirlpool: ['whirlpool.webp', `${ART}pixel.webp`]
};

/** Name, kind, description and folder, in the order of the sidebar. A folder is a room of the kind `category`. */
export const ROOMS = [
	['news', 'announcement', 'What changed in Driftwood, and when we play'],
	['general', 'text', 'Everything else'],
	['game-night', 'text', 'Who plays what, and when'],
	['The game', 'category'],
	['Driftwood', 'planning', 'A raft, a storm, and four people who should have checked the weather', 'The game'],
	['art', 'text', 'Sketches, and opinions about sketches', 'The game'],
	['bug-hunt', 'forum', 'What broke, and ideas that might break something', 'The game'],
	['handbook', 'wiki', 'How things work here', 'The game'],
	['sketches', 'gallery', 'Everything Sofia and Iris let us show', 'The game'],
	['Talk', 'category'],
	['Lounge', 'voice', '', 'Talk'],
	['Loud Room', 'voice', 'For Amara\'s keyboard', 'Talk']
];

/** Who sits in the voice room. */
export const IN_THE_LOUD_ROOM = ['mira', 'jun', 'amara'];

const GAMES = `This week:

| When | What | Seats |
|---|---|---|
| Fri, 21:00 | Goblin Tax, the last boss | 1 free |
| Sat, 20:00 | Driftwood playtest | everybody |
| Sun, 15:00 | Board games at Nora's | 2 free |`;

/**
 * Who says what, in this order. `file` is one of the drawings, `to` the start of the message it answers,
 * `react` who presses which emoji.
 */
export const CHAT = {
	general: [
		['nora', 'server is back. it was only the router'],
		['leo', 'so it wasn\'t the cat this time'],
		['sofia', 'we don\'t know that', { react: { '😂': ['mira', 'jun', 'amara', 'theo'] } }],
		['iris', 'tonight\'s weather in the game. good luck', { file: 'storm', react: { '⛈️': ['jun', 'nora'] } }],
		['theo', 'who is in tonight? we have three, the boss wants four'],
		['jun', 'me, after 10'],
		['amara', 'me. new keyboard. you will hear it', { to: 'who is in tonight', react: { '💀': ['nora', 'theo'], '🔊': ['mira'] } }],
		['mira', 'then you sit in the Loud Room']
	],
	'game-night': [
		['nora', GAMES, { react: { '👍': ['theo', 'jun', 'mira', 'sofia'] } }],
		['jun', 'Friday: me'],
		['leo', 'I bring chips on Sunday. do not put me on the boss again'],
		['amara', 'he pulled the lever. we SAID no lever', { to: 'I bring chips' }],
		['theo', 'there is always a lever', { react: { '😂': ['leo', 'jun'] } }]
	],
	art: [
		['sofia', 'the tower, third try. too many windows?', { file: 'tower', react: { '🔥': ['mira', 'theo', 'jun', 'nora'] } }],
		['iris', 'one light should be out. like somebody forgot it', { to: 'the tower, third try' }],
		['sofia', 'stealing that'],
		['jun', 'found her break drawing', { file: 'cat', react: { '❤️': ['amara', 'nora', 'iris'] } }],
		['sofia', 'that one is finished']
	],
	Driftwood: [
		['jun', 'the keel is in. the raft now tips over more slowly'],
		['mira', 'progress'],
		['sofia', 'lighthouse tonight. it blinks, so not next to the tower please'],
		['iris', 'then the tower moves', { to: 'lighthouse tonight' }],
		['theo', 'does the seagull have a name yet'],
		['nora', 'that is your card, Theo', { react: { '😂': ['jun', 'sofia', 'mira'] } }]
	],
	news: [
		['mira', `# Driftwood 0.4: the storm is in

It is not friendly.

- **Storm chart**: The weather comes from somewhere now, and you can see it coming. Tie down what you want to keep.
- **The tower**: Somebody lives up there. Knock first.

## New
- **Raft**: Four seats, and a rope for each of them.
- **Fishing**: Rods wear out. So does patience.
- **Campfire**: You can cook what you caught, if you caught it.

## Fixed
- **Rowing**: Backwards is backwards again.
- **Menu**: It fits a phone.`, { files: ['whirlpool', 'storm', 'tower'], react: { '🔥': ['theo', 'nora', 'jun'], '🎉': ['sofia', 'iris', 'amara', 'leo'] } }]
	]
};

/** A private chat of Theo's with one person, and one with several. */
export const PRIVATE = [
	{ with: ['nora'], lines: [
		['nora', 'psst. Mira\'s birthday is on Saturday'],
		['theo', 'cake?'],
		['nora', 'cake. and a secret level. Sofia draws, Jun builds, you keep her busy'],
		['theo', 'I\'ll tell her the server is down'],
		['nora', 'you are good at this']
	] },
	{ with: ['nora', 'sofia', 'jun'], name: 'Secret level', lines: [
		['sofia', 'the door is a cake'],
		['jun', 'does it open'],
		['sofia', 'you have to eat it'],
		['nora', 'approved']
	] }
];

/** The cards of Driftwood: title, column, days from today (null: no date), who, how urgent, and more fields. */
export const CARDS = [
	['Raft tips over when four people stand on one side', 'in_progress', 0, 'jun', 'urgent', { notes: 'It has no keel. Whose idea was that?', checklist: [['Weigh the raft', true], ['Add a keel', true], ['Four people, one side', false]] }],
	['Storm sounds', 'in_progress', 3, 'amara', 'medium', { checklist: [['Rain on wood', true], ['Rain on people', false]] }],
	['Draw the lighthouse', 'in_progress', 4, 'sofia', 'high'],
	['Fishing: line snaps too early', 'todo', 1, 'theo', 'high'],
	['Name the seagull', 'todo', 5, 'theo', 'low'],
	['Playtest with everybody', 'todo', 6, 'nora', 'high'],
	['Second island', 'todo', 9, 'iris', 'medium'],
	['Controller: A and B are swapped', 'todo', 9, 'leo', 'medium'],
	['Trailer, 30 seconds', 'todo', 13, 'mira', 'medium'],
	['Goodbye party for the old menu', 'todo', 17, 'leo', 'low'],
	['Pets on board', 'ideas', null, 'theo', 'low'],
	['Message in a bottle from other players', 'ideas', null, 'iris', 'medium'],
	['A shop that only sells rope', 'ideas', null, null, 'low'],
	['Rowing goes backwards', 'done', -1, 'theo', 'high'],
	['Menu fits a phone', 'done', -3, 'leo', 'medium'],
	['Campfire light', 'done', -6, 'sofia', 'medium'],
	['Rope for every seat', 'done', -6, 'jun', 'medium'],
	['Tower, third try', 'done', -10, 'sofia', 'high'],
	['Waves come from the side', 'done', -14, 'jun', 'medium'],
	['First storm', 'done', -19, 'iris', 'high']
];

/** Threads of the forum: `up` presses the arrow; the reply with `solves` is marked as the answer by whoever asked. */
export const THREADS = [
	{ who: 'sofia', title: 'Name the lighthouse keeper', category: 'Idea', body: 'He has a beard, one good eye and opinions about boats. Name him before I do.', up: ['iris'],
		replies: [['jun', 'Gary.'], ['nora', 'It cannot be Gary.'], ['sofia', 'It is Gary now.']] },
	{ who: 'leo', title: 'No sound on the second monitor', category: 'Question', body: 'I drag the window over and the sound stops. Is that me or the game?', up: [],
		replies: [['nora', 'That is your dock. Pull the plug, wait ten seconds, put it back.', { solves: true, up: ['leo', 'theo'] }], ['leo', 'Thirty euros for this dock.']] },
	{ who: 'theo', title: 'Should the seagull steal things?', category: 'Idea', body: 'It sits there and judges us. It could at least work for it.\n\nSmall things only: bait, a hat, the key to the tower.', up: ['sofia', 'iris', 'jun', 'amara', 'nora'],
		replies: [['sofia', 'Only shiny things.', { up: ['theo', 'nora'] }], ['amara', 'Only MY things, knowing this game.', { up: ['jun', 'theo', 'leo'] }]] },
	{ who: 'jun', title: 'Raft flips when everybody stands on one side', category: 'Bug', tags: ['Raft'], body: 'Four people, one side, goodbye raft. Every time.\n\n1. Everybody goes left.\n2. Wait two seconds.\n3. Swim.\n\nVersion 0.4, the raft with the small sail.', up: ['theo', 'leo', 'nora'],
		replies: [['iris', 'Same with three people and the anvil.'], ['leo', 'why do you have an anvil', { up: ['theo'] }], ['mira', 'Found it: the raft has no keel. It gets one in 0.4.1. Then stand wherever you like.', { solves: true, up: ['jun', 'iris', 'theo', 'amara'] }]] }
];

/** Pages of the wiki: title, text and the page it stands under. */
export const PAGES = [
	['Start here', `Night Crew is eight people, one raft and a server in Mira's hallway.

Read these three and you know more than Leo:

- [[Game night]]: when we play, and what happens when you are late
- [[House rules]]: short, because nobody reads long ones
- [[Build Driftwood]]: if you want to break the game before we do

> If something is wrong here, press **Edit page** and fix it. That is the whole procedure.`],
	['Game night', `Fridays at 21:00, in the **Loud Room** if Amara plays and in the **Lounge** if she sleeps.

## Before
- Update the game. Not at 20:59.
- Say in game-night if you are in. Four seats, first come.

## You are late
The raft leaves at 21:10. You can swim after it.`, 'Start here'],
	['House rules', `1. No spoilers for the last boss, not even "no spoilers but wow".
2. Whoever pulls the lever explains why.
3. Mute yourself when you eat.
4. The cat is always right.`, 'Start here'],
	['Build Driftwood', `You need Git, a free evening and patience.

\`\`\`bash
git clone https://example.com/night-crew/driftwood
cd driftwood
make raft
\`\`\`

If it says **no keel**, you have an old copy. Get the new one.`, 'Start here'],
	['Who knows what', `| Ask | About |
|---|---|
| Jun | the raft, water, why it sank |
| Sofia | anything you can see |
| Amara | anything you can hear |
| Iris | maps and traps |
| Nora | the rules |
| Mira | the server |`],
	['The world of Driftwood', 'Two islands, one tower, and a lake that is not on the map. More as soon as Iris has drawn it.'],
	['Weather', 'The storm comes from the west, always. Look at the chart before you leave the island.', 'The world of Driftwood'],
	['The tower', 'Somebody lives up there. We agreed not to say who until 0.5.', 'The world of Driftwood']
];

/** The gallery: drawing, words under it, whose. */
export const WORKS = [
	['poster', 'Poster, test print', 'sofia'],
	['fair', 'Fair after dark', 'iris'],
	['cat', 'Cat that did not fit', 'sofia'],
	['spring', 'Spring level', 'sofia'],
	['lanterns', 'Lantern lake', 'iris'],
	['forest', 'Second island, morning', 'iris'],
	['storm', 'Storm chart', 'iris'],
	['tower', 'The tower, third try', 'sofia']
];

/** What Driftwood has agreed on: question, answer, why and who wrote it down. The last one is only suggested. */
export const DECISIONS = [
	['Where does the storm come from?', 'The west. Always.', 'People learn it once and feel clever for the rest of the game.', 'iris'],
	['How many seats does the raft have?', 'Four.', 'We tried five. That was a swimming game.', 'jun'],
	['What does Gary say at night?', 'Nothing. He points.', 'Amara wants to record wind, not Gary.', 'amara'],
	['Can the seagull steal things?', 'Only shiny ones.', 'It needs a hobby. Maps stay yours, or people stop playing.', 'theo', true]
];

/** What waits for a look: `drawing` shows it as a sketch and finished, `says` what the others think of it. */
export const REVIEWS = [
	{ who: 'jun', title: 'Raft with a keel', kind: 'build', summary: 'It still tips over, but now you have time to say goodbye.', card: 'Raft tips over when four people stand on one side',
		checks: [['Three people and the anvil', 'passed'], ['Four people, one side', 'failed', 'nine seconds, then wet'], ['In the storm', 'not_run']],
		says: [['nora', 'comment', 'Nine seconds is a long goodbye. Can it be never?']] },
	{ who: 'sofia', title: 'The tower, third try', kind: 'artwork', summary: 'Fewer windows, real colours, and one light is out. Like somebody forgot it.', drawing: 'tower',
		checks: [['Fits beside the lighthouse', 'passed'], ['Still readable in the storm', 'passed'], ['On a small screen', 'not_run']],
		says: [['iris', 'comment', 'That one dark window. Yes.']] }
];

/** Cards that make themselves: name, what starts it, and the card. */
export const AUTOMATIONS = [
	['Ask who is in', { kind: 'schedule', weekdays: [4], minuteOfDay: 18 * 60 }, { title: 'Ask who is in tonight', priority: 'medium' }],
	['Put it in the news', { kind: 'card_finished' }, { title: 'Write it in news: {title}', priority: 'low' }],
	['Something broke', { kind: 'form', questions: ['What happened?', 'Where on the map?', 'Who pulled the lever?'].map((label, at) => ({ label, required: !at })) }, { title: 'Fix: {title}', priority: 'high' }]
];

/** Who says what they are at, on which card, and a card that somebody wants to give away. */
export const AT_WORK = [
	['jun', 'working', 'Raft tips over when four people stand on one side', 'Testing with sandbags. The people were tired'],
	['sofia', 'working', 'Draw the lighthouse', 'It blinks now. Too much'],
	['amara', 'needs_person', 'Storm sounds', 'Who has a wooden door I may ruin?'],
	['nora', 'free', null, 'An hour, if nobody needs rules']
];
export const HANDOVER = { who: 'leo', to: 'theo', card: 'Controller: A and B are swapped', done: 'Found it. Both work, on the wrong fingers.', left: 'Swap them, and then swap what I swapped.' };

/** Driftwood has a wiki, a forum and a gallery of its own. */
export const PROJECT_PAGES = [
	['Controls', '| Key | What it does |\n|---|---|\n| W A S D | row |\n| E | pull the lever |\n| Q | say sorry for the lever |\n| Space | jump, also off the raft |'],
	['Sounds we still need', '- Rope that is about to give up\n- A door in the wind\n- Gary, pointing\n\nAmara has the list and the microphone.']
];
export const PROJECT_THREADS = [
	{ who: 'iris', title: 'Which island comes first?', category: 'Discussion', body: 'The small one teaches you to row. The big one has the tower, and everybody wants the tower.', up: ['jun', 'theo'],
		replies: [['jun', 'Small one. Nobody can row yet.', { up: ['iris'] }], ['theo', 'I can row'], ['jun', 'I have seen you row']] }
];
export const PROJECT_WORKS = [['lanterns', 'Lantern lake, evening', 'iris'], ['whirlpool', 'Whirlpool, first colours', 'sofia'], ['tower', 'The tower, third try', 'sofia']];

/** The whiteboard of Driftwood: a plan of the two islands. Each part: kind, place (left, top, width, height) and how it looks. */
const ink = '#2b3a42', sea = '#6f9db3', sand = '#f1dfb4', wood = '#8a5a33', red = '#c4473a';
const label = (text, x, y, fontSize = 22, strokeColor = ink) => ['text', [x, y, text.length * fontSize * 0.56, fontSize * 1.4], { text, fontSize, strokeColor, fontFamily: 'sans-serif', textAlign: 'left' }];
export const BOARD = [
	['ellipse', [40, 150, 470, 330], { fillColor: sand, strokeColor: wood }],
	['ellipse', [690, 330, 250, 170], { fillColor: sand, strokeColor: wood }],
	['ellipse', [150, 330, 130, 70], { fillColor: sea, strokeColor: sea }],
	['rect', [330, 215, 44, 100], { fillColor: ink, strokeColor: ink, borderRadius: 4 }],
	['rect', [800, 380, 26, 60], { fillColor: '#ffffff', strokeColor: red, borderRadius: 4 }],
	['arrow', [690, 440, -175, -40], { strokeColor: red, strokeWidth: 5, arrowHead: 'end', strokeDash: [14, 10] }],
	['arrow', [20, 60, 230, 70], { strokeColor: sea, strokeWidth: 8, arrowHead: 'end' }],
	label('The storm, always from here', 30, 18, 26, sea), label('The tower. Knock first', 262, 180), label('Lake, not on the map', 120, 408, 18),
	label('Lighthouse', 760, 345, 20, red), label('Start', 716, 445, 26), label('Row. It is 40 seconds, or 9 with Theo', 470, 520, 20, red), label('Second island', 160, 235, 28), label('What is under here?', 560, 180, 22, wood)
];

/** The rules of the server, the roles people pick themselves, and a report for the staff. */
export const RULES = '1. No spoilers for the last boss, not even "no spoilers but wow".\n2. Whoever pulls the lever explains why.\n3. Mute yourself when you eat.\n4. The cat is always right.';
export const ROLES = [['raft-crew', 'Raft crew', 'Works on Driftwood'], ['night-owls', 'Night owls', 'Still here after midnight'], ['players', 'Playtesters', 'Break it before we ship it']];
export const HAS_ROLES = { mira: ['raft-crew', 'night-owls'], theo: ['raft-crew', 'night-owls'], jun: ['raft-crew'], sofia: ['raft-crew'], iris: ['raft-crew'], amara: ['raft-crew', 'night-owls'], leo: ['players'], nora: ['players'] };
export const REPORT = { who: 'leo', room: 'game-night', about: 'there is always a lever', reason: 'Spoilers', comment: 'Rule 1. Now I know there is a lever.' };

/** An AI that helps with Driftwood, and what it has done so far. */
export const HELPER = { name: 'deckhand', card: 'Write down what the storm does', note: 'Reading the storm chart' };

/** Friends of Theo's, and somebody who asks. */
export const FRIENDS = { of: 'theo', yes: ['nora', 'jun', 'sofia'], asks: 'iris' };

/** What Theo keeps for himself. Notes and planner live in the browser, so this goes in there and not into the server. */
export const NOTES = [
	['Names for the seagull', '- Captain Crumb\n- Steve\n- Invoice\n- Not Gary, we have a Gary\n\nNora says it is my card. See [[Things I said I would do]].', true],
	['Things I said I would do', '- [x] Rowing goes backwards\n- [ ] The fishing line\n- [ ] Name the seagull\n- [ ] Learn to row'],
	['Cake for Saturday', 'For Mira. Do not leave this open on the big screen.\n\n- Chocolate, no nuts\n- Candles: do not ask how many\n- Nora has the key']
];
export const SCRATCH = 'boss: left, left, wait, right. NOT the lever';
/** Days from today, from and to (hours), title, colour, and whether it comes back every week. */
export const EVENTS = [
	[0, 21, 23, 'Goblin Tax, the last boss', '#9bbddb', true], [1, 20, 22, 'Driftwood playtest', '#bdd19b', true], [2, 15, 18, 'Board games at Nora\'s', '#c0b0e8'],
	[-2, 18, 19, 'New chain for the bike', '#edba89'], [3, 9, 10, 'Dentist. Be brave', '#e5a9ad'], [4, 19, 20, 'Pick up the cake', '#dfc98f']
];
/** Theo's own tasks: title, column, days from today, how urgent. */
export const TASKS = [['Pick up the cake', 'todo', 4, 'high'], ['Oil the bike', 'todo', 2, 'low'], ['Call the dentist back', 'in_progress', 0, 'medium'], ['Return Leo\'s anvil', 'ideas', null, 'low'], ['Buy a second chair', 'done', -3, 'medium']];
/** Days from today, how it was, and what happened. */
export const DIARY = [[-1, 'great', 'Three tries at the boss, then Jun fell off the raft laughing. We did not win. Best evening in weeks.'], [-3, 'good', 'Rowing works. It only took saying sorry to the code.'], [-6, 'neutral', 'Rain. Real rain, not ours.']];
