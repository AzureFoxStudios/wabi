/** The colours a WebGL scene needs from the theme, as hex a renderer can read. */
export interface SceneColours {
	ground: string;
	lineStrong: string;
	line: string;
}

const ROLES = { ground: '--w-sink', lineStrong: '--w-line-strong', line: '--w-line' } as const;

export function sceneColours(host: HTMLElement): SceneColours {
	const probe = document.createElement('span');
	probe.style.cssText = 'position:absolute;visibility:hidden;transition:none!important';
	host.append(probe);
	// A canvas turns every CSS colour, color-mix() included, into plain hex. Lines are translucent
	// in some themes, so each colour is painted over the ones read before it.
	const paint = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
	const read = (role: string): string => {
		probe.style.color = `var(${role})`;
		const css = getComputedStyle(probe).color;
		if (!paint) return css;
		paint.fillStyle = css;
		paint.fillRect(0, 0, 1, 1);
		const [r, g, b] = paint.getImageData(0, 0, 1, 1).data;
		return `#${[r, g, b].map((part) => part.toString(16).padStart(2, '0')).join('')}`;
	};
	const over = (role: string): string => {
		read(ROLES.ground);
		return read(role);
	};
	const colours = { ground: read(ROLES.ground), lineStrong: over(ROLES.lineStrong), line: over(ROLES.line) };
	probe.remove();
	return colours;
}

/** Calls back when the theme changes; the roles are inline styles on the root element. */
export function onThemeChange(run: () => void): () => void {
	let frame = 0;
	const observer = new MutationObserver(() => {
		cancelAnimationFrame(frame);
		frame = requestAnimationFrame(run);
	});
	observer.observe(document.documentElement, { attributeFilter: ['data-theme', 'data-mode', 'style'] });
	return () => {
		cancelAnimationFrame(frame);
		observer.disconnect();
	};
}
