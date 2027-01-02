/** Whether this page is one panel in a window of its own (/detached). Imports nothing: the layout's first stores ask. */
export function isDetachedWindow(): boolean {
	return typeof window !== 'undefined' && window.location?.pathname === '/detached';
}

/** A query with the phone taken out: no width counts as a phone any more, the rest stays as it is. */
export function withoutPhone(query: string): string {
	return query
		.split(',')
		.map((part) => {
			if (/max-width:\s*76[78]px|width\s*<=\s*76[78]px/.test(part)) return 'not all';
			return part.trim().replace(/min-width:\s*768\.02px/, 'min-width: 0px').replace(/width\s*>=\s*768\.02px/, 'width >= 0px');
		})
		.join(', ');
}

function takePhoneOut(rules: CSSRuleList): void {
	for (const rule of rules) {
		// Asked by what it has: the rules and elements of another window are not `instanceof` this one's classes.
		if ('media' in rule && 'cssRules' in rule) {
			const { media } = rule as CSSMediaRule;
			const without = withoutPhone(media.mediaText);
			if (without !== media.mediaText) media.mediaText = without;
		}
		if ('cssRules' in rule && (rule.cssRules as CSSRuleList).length) takePhoneOut(rule.cssRules as CSSRuleList);
	}
}

/**
 * A panel's window is a piece of a desktop however narrow it is, like a panel floating in the main
 * one. The styles know a phone by its width alone: in a window 460 wide the buttons on a message
 * and the emoji key would be gone. The phone's rules are switched off here, and in styles that come
 * later; layoutStoreStates' `isMobile` stays false.
 */
export function neverAPhone(page: Document = document): () => void {
	const sheet = (owner: Node): void => {
		if (owner.nodeName !== 'STYLE' && owner.nodeName !== 'LINK') return;
		const one = owner as HTMLStyleElement | HTMLLinkElement;
		if (one.sheet) takePhoneOut(one.sheet.cssRules);
		else if ('rel' in one && one.rel === 'stylesheet') one.addEventListener('load', () => sheet(one), { once: true });
	};
	page.querySelectorAll('style, link[rel="stylesheet"]').forEach(sheet);
	const watch = new MutationObserver((changes) => {
		for (const { target, addedNodes } of changes) {
			sheet(target);
			addedNodes.forEach(sheet);
		}
	});
	watch.observe(page.head, { childList: true, subtree: true });
	return () => watch.disconnect();
}
