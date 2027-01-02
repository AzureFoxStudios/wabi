// ---------------------------------------------------------------------------
// Maps to start from. Plain text, the same anybody can type.
// ---------------------------------------------------------------------------

export interface FlowExample {
	key: 'stall' | 'fight' | 'club' | 'small';
	text: string;
}

const small = `title: The rain barrel
length: 60 rounds

source Rain: 2 every 3 rounds
store Barrel: limit 12
goal Tomatoes

Rain -> Barrel
Barrel -> Watering can: 4 water
Watering can -> Tomatoes
`;

const stall = `title: The noodle stall
about: Guests bring coins and recipes. Nothing you need costs coins, only what you wish for.
round: 10 s
day starts: 6:00
length: 14 days
start as: Ordinary

dial Price of a stall: 70 coins, 20-200 step 5

doing look: Just looking around
doing serve: Serving guests
doing cook: At the stove
doing play: Playing a song
player Quick: 12:30 Lunch = look 1, serve 2
player Ordinary: 7:30 Breakfast = look 1, serve 2; 12:30 Lunch = look 1, serve 1, play 3; 21:00 Before bed = look 1, serve 2, cook 6
player Free evening: 7:30 Breakfast = look 1, serve 2; 19:00 Evening = look 1, serve 12, cook 18, play 12
player All day: 8:00 Morning = look 1, serve 20, cook 30, play 15; 14:00 Afternoon = serve 15, cook 30, play 15; 20:00 Evening = serve 15, cook 25, play 15

source Guests: 1 every 40-90 s, while look or serve or cook or play, at 1 1, "one every minute or so"
source Street music: 1 every 40 s, while play, at 2 1, "only while you play"
source A regular says thanks: 2 every 1 min, chance 1 in 4, while cook, planned, at 3 1, "2, only while you cook"
source While you're away: 1 every 5 h, planned, at 4 1, "one every 5 hours"
chance Tip?: at 1 2
chance Applause?: planned, at 2 2, "2 in 5 give a coin"
store Tip jar: limit 5, while look or serve or cook or play, planned, at 4 2, "5 at most"
store Recipes: 18 kinds, at 1 3, "18 kinds"
step Swap doubles: planned, at 1.8 3, "2 for 1 coin"
store Coins: at 2.75 3
rule Normal pace: when Coins gets 18 a day, slow Guests, Street music, A regular says thanks to 1 in 5, planned, at 3.9 3
choice What next?: planned, at 2.75 4
step Build: planned, at 1.6 5
step Paint: planned, at 2.75 5
step Sew: planned, at 3.9 5
goal New stall: planned, at 1.6 6
goal Painted signs: planned, at 2.75 6
goal Funny hats: planned, at 3.9 6

Guests -> Tip?
Tip? -> Coins: 45% coins
Tip? -> Recipes: 55% recipes
Street music -> Applause?
Applause? -> Coins: 40% coins
A regular says thanks -> Coins: 2 coins
While you're away -> Tip jar: 1 coins
Tip jar -> Coins: 5 coins
Recipes -> Swap doubles: 2 recipes
Swap doubles -> Coins: 1 coins
Coins -> What next?
What next? -> Build: {Price of a stall} coins, first 20
What next? -> Sew: 12 coins
What next? -> Paint: 35 coins
Build -> New stall
Paint -> Painted signs
Sew -> Funny hats
New stall ..> Guests: "New recipes, but not more coins"

number coins a day: Coins per day
number days to the next stall: days to {Price of a stall} Coins
number days if you played 3 hours a day: days to {Price of a stall} Coins, as All day

chart Coins in the box over two weeks: Coins, marks New stall, Painted signs, Funny hats

row New song: every 1 h
row Guests about: 6:00-11:00 Students; 9:00-18:00 Office folks; 17:00-23:00 Families; 21:00-4:00 Night owls
row Tip jar: Tip jar

loop One visit:
- Look around (look, at 1 1) -> Serve (serve, at 2 1) "coins, recipes": who's here?
- Serve -> What do I feel like? (at 3 1)
- What do I feel like? -> Cook (cook, at 4 1) "soups, dumplings"
- What do I feel like? -> Play a song (play, at 3 2) "calm, no thinking"
- Play a song -> A wish grows (Coins, planned, at 3 3)
- Cook -> Guests react (at 4 3) "they wave, hum, bring friends"
- Guests react ..> Cook: gives you an idea
- Guests react -> A wish grows
- A wish grows -> What do I feel like?: a bit more
- A wish grows -> Phone away (at 1 3): a good place to stop
- Phone away -> Look around: songs, guests and weather change
`;

const fight = `title: Barbarian: rage in a fight
about: Getting hit and hitting back fills the bar. Every big swing needs 10.
cycle: fight, 20 rounds
length: 10 fights

dial Rage from a hit: 3 rage, 1-10 step 1
dial Swings that hit: 65 %, 5-100 step 5

source Enemy attacks: 1, "one a round"
chance Hits you?: "half of them"
source Your swings: 1, "one a round"
chance Lands?
store Rage: limit 30, "30 at most"
step Big swing: "costs 10"
goal Big swings
rule Tired: when Big swings gets 3 a fight, slow Big swing to 50%, "after 3 in one fight"

Enemy attacks -> Hits you?
Hits you? -> Gets angry: 50%
step Gets angry
Gets angry -> Rage: {Rage from a hit} rage
Your swings -> Lands?
Lands? -> Rage: {Swings that hit}% rage
Rage -> Big swing: 10 rage
Big swing -> Big swings

number big swings a fight: Big swings per fight
number rounds to the first one: rounds to 1 Big swings
chart Rage: Rage, marks Big swings
`;

const club = `title: The club's cash box
about: What comes in from members, and what the club can pay for.
round: 1 day
cycle: month, 30 days
length: 12 months

dial Members: 24 people, 5-80 step 1
dial Fee: 6 coins, 1-20 step 1

source Fees: {Members} every 30 days, "once a month"
store Still to pay
step Collect
store Cash box: start 120
source Cake sale: 60 every 45-75 days, "every two months or so"
exit Rent: "90 a month"
source Rent is due: 1 every 30 days
step Pay the rent
choice What for?: "the club votes"
goal New games
goal Summer party

Fees -> Still to pay: {Members} people
Still to pay -> Collect
Collect -> Cash box: {Fee} coins
Cake sale -> Cash box: 60 coins
Rent is due -> Pay the rent
Cash box -> Pay the rent: 90 coins
Pay the rent -> Rent
Cash box -> What for?
What for? -> New games: 45 coins
What for? -> Summer party: 220 coins

number coins a month: Cash box per month
number games after a year: New games at the end
chart Coins in the box: Cash box, marks New games, Summer party
`;

export const FLOW_EXAMPLES: readonly FlowExample[] = [
	{ key: 'small', text: small },
	{ key: 'stall', text: stall },
	{ key: 'fight', text: fight },
	{ key: 'club', text: club }
];
