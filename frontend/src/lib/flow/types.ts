// ---------------------------------------------------------------------------
// What a flow map is, apart from where it is written down. Text in a message or
// a page (text.ts) and parts on a whiteboard (board.ts) both become one of these,
// and one engine (engine.ts) plays it.
// ---------------------------------------------------------------------------

export type PartKind = 'source' | 'store' | 'step' | 'chance' | 'choice' | 'rule' | 'exit' | 'goal';
export const PART_KINDS: readonly PartKind[] = ['source', 'store', 'step', 'chance', 'choice', 'rule', 'exit', 'goal'];

/** A number, or the name of the dial that gives it. */
export type Num = number | string;

/** A stretch of time. `round` is for maps without a clock, `cycle` is what the map itself goes round in: a fight, a season. */
export type TimeUnit = 'round' | 'cycle' | 's' | 'min' | 'h' | 'day' | 'week' | 'month' | 'year';
export interface Span {
	from: number;
	/** The same as `from` unless it varies. */
	to: number;
	unit: TimeUnit;
}

export type RuleWhen = 'over' | 'under' | 'has';
export type RuleThen = 'slow' | 'stop' | 'open';
export interface Rule {
	/** The part it looks at. */
	of: string;
	when: RuleWhen;
	/** It looks at how many came since the day (or fight, or week) began. */
	today?: boolean;
	than: Num;
	then: RuleThen;
	/** slow: how fast they still go, in percent. */
	speed: Num;
	/** The parts it slows, stops or opens. */
	on: string[];
	/** What the box says while it is on. */
	named?: string;
}

export interface Part {
	/** Unique in the map. In text it is the name. */
	id: string;
	kind: PartKind;
	name: string;
	/** Small grey words under the name. */
	note?: string;
	/** Drawn dashed. */
	planned?: boolean;
	/** Where it stands: column and row. Without it the map lays itself out. */
	at?: [number, number];

	/** Source: how many at once. */
	gives?: Num;
	/** Source: how long until the next. Every round without it. */
	every?: Span;
	/** Source: in percent, whether it gives anything when its time has come. */
	odds?: Num;
	/** Source or store: gives something only during one of these. */
	during?: string[];
	/** Source: only in these hours, as rounds into the day. */
	hours?: [number, number];

	/** Store: what is in it at the start. */
	start?: Num;
	/** Store: the most it holds. 0 or missing is no limit. */
	limit?: Num;
	/** Store: a collection of so many kinds. What is there already is a double. */
	kinds?: number;

	/** Step: how long it works on one. */
	takes?: Span;

	rule?: Rule;
}

export interface Link {
	id: string;
	from: string;
	to: string;
	/** How many go along at once: the most in one round, what a step needs, or what is paid. Out of a chance: how many it gives for one that wins. */
	amount: Num;
	/** Out of a source, when nobody wrote a number: all that it gives. */
	all?: boolean;
	/** Out of a chance: how often, in percent. Without it, what the others leave. */
	share?: Num;
	/** What it is: "coins". */
	thing?: string;
	/** Into a step: the first time costs only this. */
	first?: Num;
	/** Into a step: each time costs this much more. */
	more?: Num;
	/** A remark drawn as a dotted line. It carries nothing and changes nothing. */
	remark?: boolean;
	label?: string;
}

/** A number the reader can turn. */
export interface Dial {
	name: string;
	value: number;
	min: number;
	max: number;
	step: number;
	unit?: string;
}

export interface Doing {
	key: string;
	/** The sentence beside the clock. */
	says: string;
}

export interface Visit {
	/** Rounds into the day. */
	at: number;
	name: string;
	does: { doing: string; rounds: number }[];
}

/** One kind of player: when they drop in and what they do. */
export interface Player {
	name: string;
	visits: Visit[];
}

export interface Row {
	name: string;
	/** Bars, in rounds into the day. */
	bars: { from: number; to: number; name: string }[];
	/** Or a mark every so many rounds. */
	every?: number;
	/** Or a mark whenever this part gets something. */
	of?: string;
}

export interface LoopStep {
	name: string;
	/** Lit while this is being done, or when this part gets something. */
	when?: string;
	note?: string;
	choice?: boolean;
	planned?: boolean;
	at?: [number, number];
}
export interface LoopLink {
	from: string;
	to: string;
	label?: string;
	remark?: boolean;
}
/** What a player does, step by step. */
export interface Loop {
	name: string;
	steps: LoopStep[];
	links: LoopLink[];
}

export type MeasureKind = 'per' | 'time' | 'end' | 'chance';
/** One big number above the map. */
export interface Measure {
	/** The words under the number. */
	name: string;
	kind: MeasureKind;
	part: string;
	/** time, chance: how many. */
	count?: Num;
	/** per: a day unless it says otherwise. time: what it is counted in. */
	unit?: TimeUnit;
	/** As this kind of player, whoever is chosen. */
	as?: string;
}

export interface Chart {
	name?: string;
	parts: string[];
	/** Marked on the line whenever one of these gets something. */
	marks: string[];
}

export const FLOW_VIEWS = ['numbers', 'day', 'loop', 'map', 'chart', 'compare'] as const;
export type FlowViewName = (typeof FLOW_VIEWS)[number];

export interface FlowDoc {
	title: string;
	about: string;
	/** Seconds in a round. 0: rounds without a clock. */
	round: number;
	/** What the day view shows once around. Usually a day. */
	cycle: { name: string; rounds: number };
	/** The hour a day starts at, in rounds. */
	opens: number;
	/** How many days a run lasts. */
	length: number;
	seed: number;
	parts: Part[];
	links: Link[];
	dials: Dial[];
	doings: Doing[];
	players: Player[];
	/** Who is chosen at the start. */
	starts?: string;
	rows: Row[];
	loop: Loop | null;
	numbers: Measure[];
	chart: Chart | null;
	/** Which views, in this order. All that have something to show without it. */
	show?: FlowViewName[];
}

export const emptyDoc = (): FlowDoc => ({
	title: '',
	about: '',
	round: 0,
	cycle: { name: 'round', rounds: 1 },
	opens: 0,
	length: 60,
	seed: 1,
	parts: [],
	links: [],
	dials: [],
	doings: [],
	players: [],
	rows: [],
	loop: null,
	numbers: [],
	chart: null
});

/** What somebody may turn without changing the map itself. */
export interface FlowChoices {
	player?: string;
	dials?: Record<string, number>;
	/** Rules that are switched off. */
	off?: string[];
	/** By choice part: the link that is always taken. In turn without it. */
	picks?: Record<string, string>;
	/** Leave out what is not built yet. */
	built?: boolean;
	/** Single numbers changed by tapping a part: `<id>.<field>`. */
	edits?: Record<string, number>;
	seed?: number;
}

export const FLOW_LIMITS = {
	/** Characters in one block. */
	text: 12_000,
	parts: 60,
	/** With the lines that rules draw. The one from a rule to what it watches is always there. */
	links: 160,
	/** Steps of a visit. */
	steps: 40,
	/** Lines of any other kind: sliders, rows of the day, things a player does. */
	lines: 24,
	/** Rounds in one run. */
	rounds: 250_000,
	count: 1_000_000,
	/**
	 * What one run may cost: every part, link and roll that is looked at. A run that costs more ends there, at the
	 * same round for everybody. Anybody can write a map into a room, and nobody's page may stand still for it.
	 */
	work: 5_000_000
} as const;
