declare module '@sunbox/occt-import-js' {
	const factory: (options: { wasmBinary: ArrayBuffer }) => Promise<any>;
	export default factory;
}

declare module '@sunbox/occt-import-js/dist/occt-import-js.wasm?url' {
	const url: string;
	export default url;
}
