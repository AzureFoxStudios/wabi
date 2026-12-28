/** Outlines of what lies in the conversation, for a box of `w` × `h`. The bubble's tail and the chip's hang below it. */
export const SHAPES = {
	/** A forum post: speech with a tail. */
	bubble(w: number, h: number): string {
		const r = 12;
		return `M${r} 0H${w - r}Q${w} 0 ${w} ${r}V${h - r}Q${w} ${h} ${w - r} ${h}H44L22 ${h + 13}L25 ${h}H${r}Q0 ${h} 0 ${h - r}V${r}Q0 0 ${r} 0Z`;
	},
	/** A wiki page: a sheet with a corner turned down. */
	sheet: (w: number, h: number) => `M2 0H${w - 18}L${w} 18V${h - 2}Q${w} ${h} ${w - 2} ${h}H2Q0 ${h} 0 ${h - 2}V2Q0 0 2 0Z`,
	/** A picture. */
	print: (w: number, h: number) => `M4 0H${w - 4}Q${w} 0 ${w} 4V${h - 4}Q${w} ${h} ${w - 4} ${h}H4Q0 ${h} 0 ${h - 4}V4Q0 0 4 0Z`,
	/** How many comments a picture has. */
	chip(w: number, h: number): string {
		const r = 9, b = h - 4;
		return `M${r} 0H${w - r}Q${w} 0 ${w} ${r}V${b - r}Q${w} ${b} ${w - r} ${b}H15L8 ${h + 1}L9 ${b}Q0 ${b} 0 ${b - r}V${r}Q0 0 ${r} 0Z`;
	},
	/** The replies to a post: a smaller bubble that comes out of it. */
	reply(w: number, h: number): string {
		const r = 9;
		return `M${r + 5} 0H${w - r}Q${w} 0 ${w} ${r}V${h - r}Q${w} ${h} ${w - r} ${h}H${r + 5}Q5 ${h} 5 ${h - r}V${r + 4}L0 4Q3 0 ${r + 5} 0Z`;
	}
};
export type Shape = keyof typeof SHAPES;
