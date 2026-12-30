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
