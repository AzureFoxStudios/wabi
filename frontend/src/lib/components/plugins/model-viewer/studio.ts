// A small linear HDR panorama, prefiltered by Three on first use. Reflections
// stay consistent across app themes, without fetching a remote environment.
export function studioEnvironment(three: any) {
	const width = 256;
	const height = width / 2;
	const data = new Uint16Array(width * height * 4);
	const half = three.DataUtils.toHalfFloat;
	for (let y = 0; y < height; y++) {
		const v = (y + 0.5) / height;
		const sky = 0.07 + 0.42 * Math.max(0, Math.sin((v - 0.5) * Math.PI));
		for (let x = 0; x < width; x++) {
			const u = (x + 0.5) / width;
			const key = Math.abs(u - 0.84) < 0.09 && Math.abs(v - 0.7) < 0.09 ? 4 : 0;
			const edge = Math.abs(u - 0.36) < 0.035 && Math.abs(v - 0.57) < 0.17 ? 6 : 0;
			const i = 4 * (y * width + x);
			data[i] = half(sky + key + edge * 0.74);
			data[i + 1] = half(sky + key * 0.96 + edge * 0.87);
			data[i + 2] = half(sky * 1.08 + key * 0.91 + edge);
			data[i + 3] = half(1);
		}
	}
	const map = new three.DataTexture(data, width, height, three.RGBAFormat, three.HalfFloatType);
	map.mapping = three.EquirectangularReflectionMapping;
	map.magFilter = map.minFilter = three.LinearFilter;
	map.needsUpdate = true;
	return map;
}
