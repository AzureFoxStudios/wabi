/** The colours of the street map: big roads stand out from small ones, and a road's number stays readable. */
import type { LayerSpecification, Map as VectorMap } from 'maplibre-gl';

interface Look { land: string; water: string; park: string; building: string; text: string; highway: string; major: string; road: string; edge: string; rail: string }
export const LOOKS: Record<string, Look> = {
	atlas: { land: '#f3edda', water: '#8bcde3', park: '#cad8ae', building: '#d8cbb3', text: '#423f37', highway: '#ee9f5c', major: '#ffdb8f', road: '#ffffff', edge: '#cdbb98', rail: '#a9a395' },
	parchment: { land: '#ead9b6', water: '#a9c4bf', park: '#b8bc91', building: '#bd9e75', text: '#51402c', highway: '#c98a50', major: '#f0cd8f', road: '#faf0d4', edge: '#b89c6c', rail: '#9c8a6b' },
	moonlight: { land: '#252b43', water: '#131c32', park: '#344e53', building: '#8992b8', text: '#f2eafc', highway: '#b98a63', major: '#7a84ab', road: '#4b5577', edge: '#1a2035', rail: '#5f6788' },
	sakura: { land: '#f4e5ed', water: '#b3d6e3', park: '#c8d7c1', building: '#d8a8bb', text: '#654658', highway: '#e5958a', major: '#fbd9a3', road: '#ffffff', edge: '#d3aebd', rail: '#b39aa8' }
};

/** The map draws each size of road in layers of its own, and says in their names which. */
export function roadColour(id: string, look: Look): string {
	if (id.includes('rail')) return look.rail;
	if (id.includes('casing')) return look.edge;
	if (id.includes('motorway')) return look.highway;
	return /trunk|primary|secondary|tertiary|road_link|bridge_link|tunnel_link/.test(id) ? look.major : look.road;
}

/** White runways and borders would glare at night. */
const LINES: Record<string, keyof Look> = { aeroway: 'road', boundary: 'rail', waterway: 'water' };

/** The sign with a road's number brings its own colours: white letters on it would be an empty box. */
const isRoadSign = (layer: LayerSpecification): boolean => layer.type === 'symbol' && JSON.stringify(layer.layout?.['text-field'] ?? '').includes('"ref"') && !!layer.layout?.['icon-image'];

export function paintLook(map: VectorMap, name: string, buildings: number): void {
	const look = LOOKS[name];
	for (const layer of map.getStyle()?.layers ?? []) {
		if (layer.id.startsWith('wabi-') && layer.id !== 'wabi-buildings') continue;
		const source = 'source-layer' in layer ? layer['source-layer'] : '';
		if (layer.type === 'background') map.setPaintProperty(layer.id, 'background-color', look.land);
		else if (layer.type === 'fill' && layer.paint?.['fill-pattern']) map.setPaintProperty(layer.id, 'fill-opacity', name === 'moonlight' ? 0.1 : 0.8);
		else if (layer.type === 'fill') {
			map.setPaintProperty(layer.id, 'fill-color', source === 'water' ? look.water : source === 'building' ? look.building : source === 'park' || source === 'landcover' ? look.park : look.land);
		} else if (layer.type === 'line' && source === 'transportation') map.setPaintProperty(layer.id, 'line-color', roadColour(layer.id, look));
		else if (layer.type === 'line' && LINES[source ?? '']) map.setPaintProperty(layer.id, 'line-color', look[LINES[source ?? '']]);
		else if (layer.type === 'symbol' && layer.layout?.['text-field'] && !isRoadSign(layer)) {
			map.setPaintProperty(layer.id, 'text-color', look.text);
			map.setPaintProperty(layer.id, 'text-halo-color', look.land);
		} else if (layer.type === 'fill-extrusion') { map.setPaintProperty(layer.id, 'fill-extrusion-color', look.building); map.setPaintProperty(layer.id, 'fill-extrusion-opacity', buildings); }
	}
}
