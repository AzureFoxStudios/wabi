export default async ({ page, open }) => {
	await open.workspace('Whiteboard');
	await page.locator('.whiteboard-stage').waitFor();
	await page.evaluate(async () => {
		const { boardStore } = await import('/src/lib/whiteboard/boardStore.ts');
		const { newFlowNode, newFlowLink } = await import('/src/lib/whiteboard/flowParts.ts');
		const part = (role, label, col, row, more = {}) => ({ ...newFlowNode(role, label, col * 182, row * 150, '', 1), ...more });
		const guests = part('source', 'Guests', 0, 1, { rate: 3 });
		const waiting = part('store', 'Waiting', 1, 1, { limit: 8, start: 4 });
		const left = part('exit', 'Go home hungry', 1, 2);
		const noodles = part('store', 'Noodles', 2, 0, { start: 31 });
		const cook = part('step', 'Cook', 2, 1);
		const till = part('store', 'Till', 3, 1, { start: 12 });
		const shop = part('step', 'Shop', 3, 0);
		const stall = part('goal', 'New stall', 4, 1);
		const parts = [guests, waiting, left, noodles, cook, till, shop, stall];
		const link = (from, to, amount, resource) => ({ ...newFlowLink(from, to, 2, amount), resource });
		boardStore.addFlowMap([...parts, link(guests, waiting, 3, 'guests'), link(waiting, left, 1, 'guest'), link(waiting, cook, 2, 'guests'), link(noodles, cook, 2, 'noodles'), link(cook, till, 6, 'coins'), link(till, shop, 4, 'coins'), link(shop, noodles, 5, 'noodles'), link(till, stall, 2, 'coins')]);
		boardStore.select([]);
		const { width, height } = document.querySelector('.whiteboard-stage').getBoundingClientRect();
		const zoom = Math.min(1, width / 980);
		boardStore.setViewport({ zoom, x: 342 - width / 2 / zoom, y: 155 - height / 2 / zoom });
	});
	await page.addStyleTag({ content: '.wb-options { display: none !important }' });
	return page.locator('.whiteboard-stage');
};
export const look = { width: 1360, height: 740, margin: 0 };
