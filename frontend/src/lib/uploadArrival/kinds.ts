/**
 * The upload animations (Settings › Appearance › Effects). README.md says how to add or drop one.
 */

/** Every choice, in the order Settings shows them. `plain` is the bar without any picture. */
export const ARRIVAL_KINDS = ['flood', 'dots', 'ink', 'darkroom', 'mosaic', 'plain'] as const;
export type ArrivalKind = (typeof ARRIVAL_KINDS)[number];
/** The kinds that draw a picture. */
export type PictureKind = Exclude<ArrivalKind, 'plain'>;
export const PICTURE_KINDS = ARRIVAL_KINDS.filter((kind): kind is PictureKind => kind !== 'plain');

export const DEFAULT_ARRIVAL: ArrivalKind = 'flood';

export function arrivalKind(value: unknown): ArrivalKind {
	return ARRIVAL_KINDS.find((kind) => kind === value) ?? DEFAULT_ARRIVAL;
}
