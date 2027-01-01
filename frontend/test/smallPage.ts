/** Elements with words in them, as far as the code looks that copies words. A selector is a name, or `.class`, `[name="value"]` and `:not(.class)` in a row. */
export class SmallElement {
	readonly nodeType = 1;
	parent: SmallElement | null = null;
	childNodes: (SmallElement | SmallText)[] = [];
	constructor(readonly localName: string, public attributes: Record<string, string> = {}, inside: (SmallElement | string)[] = []) { this.append(inside); }
	append(inside: (SmallElement | string)[]) {
		for (const one of inside) this.childNodes.push(typeof one === 'string' ? new SmallText(one) : Object.assign(one, { parent: this }));
	}
	remove() { this.parent!.childNodes = this.parent!.childNodes.filter((one) => one !== this); }
	after(words: string) { const { childNodes } = this.parent!; childNodes.splice(childNodes.indexOf(this) + 1, 0, new SmallText(words)); }
	get previousElementSibling(): SmallElement | null {
		const before = this.parent?.childNodes ?? [];
		return before.slice(0, before.indexOf(this)).filter((one): one is SmallElement => one instanceof SmallElement).pop() ?? null;
	}
	matches(selector: string): boolean {
		const classes = (this.attributes.class ?? '').split(' ');
		return selector.split(/,\s*/).some((one) => [...one.matchAll(/:not\(\.([\w-]+)\)|\.([\w-]+)|\[([\w-]+)="([^"]*)"\]|([\w-]+|\*)/g)]
			.every(([, not, has, name, value, tag]) => (not ? !classes.includes(not) : has ? classes.includes(has) : name ? this.attributes[name] === value : tag === '*' || tag === this.localName)));
	}
	querySelectorAll(selector: string): SmallElement[] {
		return this.childNodes.flatMap((one) => (one instanceof SmallElement ? [...(one.matches(selector) ? [one] : []), ...one.querySelectorAll(selector)] : []));
	}
	querySelector(selector: string): SmallElement | null { return this.querySelectorAll(selector)[0] ?? null; }
	closest(selector: string): SmallElement | null { return this.matches(selector) ? this : this.parent?.closest(selector) ?? null; }
	cloneNode(): SmallElement { return new SmallElement(this.localName, { ...this.attributes }, this.childNodes.map((one) => (one instanceof SmallElement ? one.cloneNode() : one.nodeValue))); }
	get textContent(): string { return this.childNodes.map((one) => (one instanceof SmallElement ? one.textContent : one.nodeValue)).join(''); }
	set textContent(words: string) { this.childNodes = [new SmallText(words)]; }
}
class SmallText { readonly nodeType = 3; constructor(readonly nodeValue: string) {} }
