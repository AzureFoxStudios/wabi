import type { ExpressionSpecification, StyleSpecification } from 'maplibre-gl';

/** From here on a name also stands there in the letters of the place, as on its signs. */
const BOTH_NAMES = 8;

/**
 * The street map's own look, without what makes the first sight of the world two megabytes heavy: the
 * painted mountains under it, and the letters of every alphabet on earth for the names of the countries.
 * Far out a name stands there once, in the person's language.
 */
export function lighter(style: StyleSpecification, language: string): StyleSpecification {
	const pictures = new Set(Object.entries(style.sources).filter(([, { type }]) => type === 'raster').map(([id]) => id));
	const once: ExpressionSpecification = ['coalesce', ['get', `name:${language}`], ['get', 'name:en'], ['get', 'name_en'], ['get', 'name:latin'], ['get', 'name']];
	return {
		...style,
		sources: Object.fromEntries(Object.entries(style.sources).filter(([id]) => !pictures.has(id))),
		layers: style.layers.filter((layer) => !('source' in layer && typeof layer.source === 'string' && pictures.has(layer.source))).map((layer) => {
			const text = layer.type === 'symbol' ? layer.layout?.['text-field'] : undefined;
			// A road's number stays what it is.
			if (layer.type !== 'symbol' || !JSON.stringify(text ?? '').includes('name')) return layer;
			if ((layer.minzoom ?? 0) >= BOTH_NAMES) return layer;
			return { ...layer, layout: { ...layer.layout, 'text-field': ['step', ['zoom'], once, BOTH_NAMES, text] as ExpressionSpecification } };
		})
	};
}
