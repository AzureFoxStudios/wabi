import type { SizeOf, TextStyle } from './layout';

/** Measures words the way the page will break them. `where` gives the fonts; the box itself is never seen. */
export function measurer(where: HTMLElement): { sizeOf: SizeOf; forget: () => void } {
	const known = new Map<string, { w: number; h: number }>();
	const boxes = new Map<TextStyle, HTMLElement>();
	const boxOf = (style: TextStyle): HTMLElement => {
		let box = boxes.get(style);
		if (!box) {
			box = document.createElement('div');
			box.className = `flow-text flow-text--${style}`;
			box.setAttribute('aria-hidden', 'true');
			box.style.cssText = 'position:absolute;left:0;top:0;visibility:hidden;pointer-events:none;width:max-content;contain:layout style';
			where.append(box);
			boxes.set(style, box);
		}
		return box;
	};
	const range = document.createRange();
	return {
		sizeOf(text, style, most) {
			const key = `${style} ${Math.round(most)} ${text}`;
			let size = known.get(key);
			if (!size) {
				const box = boxOf(style);
				box.style.maxWidth = `${Math.round(most)}px`;
				box.textContent = text;
				range.selectNodeContents(box);
				// The box is as wide as it may be once the words break; the lines themselves are narrower.
				let left = Infinity;
				let right = 0;
				for (const line of range.getClientRects()) {
					left = Math.min(left, line.left);
					right = Math.max(right, line.right);
				}
				const zoom = box.offsetWidth ? box.getBoundingClientRect().width / box.offsetWidth : 1;
				size = { w: Math.ceil((right > left ? right - left : 0) / (zoom || 1)) + 1, h: box.offsetHeight };
				known.set(key, size);
			}
			return size;
		},
		forget() {
			known.clear();
			for (const box of boxes.values()) box.remove();
			boxes.clear();
		}
	};
}
