/**
 * Night Crew, the made-up group of the opening page. It is the same group as in the pictures of Wabi
 * (scripts/pictures/night-crew.mjs), so whoever sees both meets the same people.
 */
interface Person {
	name: string;
	/** Which face of pictures/crew.webp is theirs. Leo has none. */
	face?: number;
	/** The colour of the look their name is mixed with. */
	ink: string;
}

export const CREW = {
	amara: { name: 'Amara Okafor', face: 0, ink: '--w-danger' },
	iris: { name: 'Iris Wong', face: 1, ink: '--w-info' },
	jun: { name: 'Jun Sato', face: 2, ink: '--w-info' },
	mira: { name: 'Mira', face: 3, ink: '--w-ok' },
	nora: { name: 'Nora Ellis', face: 4, ink: '--w-info' },
	sofia: { name: 'Sofia Reyes', face: 5, ink: '--w-seal' },
	theo: { name: 'Theo Park', face: 6, ink: '--w-warn' },
	leo: { name: 'Leo Martin', ink: '--w-mute' }
} satisfies Record<string, Person>;

export type Who = keyof typeof CREW;

/** What is on an evening: [how long to wait, what happens then]. */
export type Step = [wait: number, then: () => void];

/** Runs the steps one after another, `again` and again or once. Stopped, it goes on later where it was. */
export function clockwork(steps: Step[], again = true): { go: () => void; stop: () => void } {
	let at = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const next = () => {
		timer = setTimeout(() => {
			steps[at][1]();
			at = again ? (at + 1) % steps.length : at + 1;
			timer = undefined;
			if (at < steps.length) next();
		}, steps[at][0]);
	};
	return {
		go: () => { if (timer === undefined && at < steps.length) next(); },
		stop: () => { clearTimeout(timer); timer = undefined; }
	};
}

/** Tells whether an element is in the middle of the window. Every window has one, also where a page that somebody has enlarged never fits in. */
export function watchSight(element: Element, tell: (seen: boolean) => void): () => void {
	const eyes = new IntersectionObserver((entries) => tell(entries.at(-1)!.isIntersecting), { rootMargin: '-45% 0px' });
	eyes.observe(element);
	return () => eyes.disconnect();
}
