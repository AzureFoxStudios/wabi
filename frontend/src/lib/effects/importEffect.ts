/**
 * A background effect from the person's own file: a module whose default export (or first export) is an
 * AmbientEffect class. It runs as code in this page, which is why the row that offers it says so.
 */
import { effectsRegistry } from './registry';

export async function registerImportedEffect(code: string): Promise<string> {
	const url = URL.createObjectURL(new Blob([code], { type: 'application/javascript' }));
	try {
		const module = await import(/* @vite-ignore */ url);
		const Effect = module.default ?? Object.values(module)[0];
		if (typeof Effect !== 'function') throw new Error('No effect class in the file');
		const effect = new Effect();
		if (!effect.id || !effect.name || !effect.render) throw new Error('The effect needs an id, a name and render()');
		effectsRegistry.register(effect);
		return effect.id;
	} finally {
		URL.revokeObjectURL(url);
	}
}
