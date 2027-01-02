import type { Knob } from './plan';
import { valueIn, type KnobValues } from './shaderFile';

/** `wave_speed`, `waveSpeed` and `u_wave_speed` all read "Wave speed". */
export function knobLabel(knob: { name: string; label?: string }): string {
	if (knob.label?.trim()) return knob.label.trim();
	const words = knob.name.replace(/^(u_|_+)(?=.)/, '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_+/g, ' ').trim().toLowerCase();
	return words ? words[0].toUpperCase() + words.slice(1) : knob.name;
}

/** As many places behind the point as the step has, and never `0.30000000000000004`. */
export function placesOf(step: number): number {
	for (let places = 0; places < 5; places++) if (Math.abs(step * 10 ** places - Math.round(step * 10 ** places)) < 1e-6) return places;
	return step < 0.001 ? 5 : 3;
}
/** What can be drawn here in the place of a picture; the last ones only where the file asks for them. */
export const ownPictureNames = (knob: Knob): string[] => { const asked = knob.kind === 'picture' ? knob.own : ''; return [...(asked === 'drawn' ? ['drawn'] : []), 'noise', 'sprite', 'white', 'black', ...(asked === 'flat' || asked === 'clear' ? [asked] : [])]; };
const tidy = (value: number): string => String(Number(value.toFixed(5)));
const decimal = (value: number): string => (Number.isInteger(Number(tidy(value))) ? `${tidy(value)}.0` : tidy(value));

/** What everything stands at, one line for each, as it is written in a shader. */
export function valuesAsText(knobs: Knob[], values: KnobValues): string {
	return knobs.flatMap((knob) => {
		if (knob.kind === 'picture') return [];
		const now = valueIn(values, knob.name) ?? knob.start, whole = /^(int|uint|[iu]vec)/.test(knob.type);
		const one = (value: number) => (knob.type === 'bool' ? String(value !== 0) : whole ? tidy(value) : decimal(value));
		return [`${knob.name} = ${now.length === 1 ? one(now[0]) : `${knob.type}(${now.map(one).join(', ')})`}`];
	}).join('\n');
}

const part = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 255).toString(16).padStart(2, '0');
export const hexOf = (color: number[]): string => `#${color.slice(0, 3).map(part).join('')}`;
/** The new colour, with as much of it to see through as before. */
export const colorOf = (hex: string, before: number[]): number[] => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255).concat(before.slice(3));
