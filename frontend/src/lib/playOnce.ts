/**
 * Plays an entrance once per page load. A row can be built again while its entrance is still due (a
 * new message moves the cards above it to another place in the page), and must then simply be there.
 * Style it with `:global([data-play='…'])`.
 */
const played = new Set<string>();

export function playOnce(node: HTMLElement, { name, id, due }: { name: string; id: string; due: boolean }): void {
	const key = `${name}:${id}`;
	if (!due || played.has(key)) return;
	played.add(key);
	node.dataset.play = name;
	const end = (event: Event) => {
		// The end of something inside this node is not the end of its own entrance.
		if (event.target !== node) return;
		delete node.dataset.play;
		node.removeEventListener('animationend', end);
	};
	node.addEventListener('animationend', end);
}
