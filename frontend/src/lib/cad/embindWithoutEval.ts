/**
 * The STEP and IGES reader (`@sunbox/occt-import-js`, made with Emscripten) writes
 * small functions as text and has `Function` turn them into code. A page may do that
 * only under `'unsafe-eval'`, which allows any text to become code, so the desktop
 * app and `Caddyfile.example` forbid it.
 *
 * It writes two kinds only, and always in the same shape. This stand-in for `Function`
 * recognises them and gives back the same function without running any text. The library
 * itself stays as it is published. A text of another shape is refused, so an update of
 * the library that writes something new fails in `embindWithoutEval.test.ts`.
 */
interface WireType {
	isVoid?: boolean;
	name: string;
	argPackAdvance: number;
	fromWireType(value: unknown): unknown;
	toWireType(destructors: unknown[], value: unknown): unknown;
	readValueFromPointer(pointer: number): unknown;
}

const INVOKER = ['humanName', 'throwBindingError', 'invoker', 'fn', 'runDestructors', 'retType', 'classParam'];

/** JavaScript calls a function of the library. */
function invoker(names: string[], body: string) {
	const count = names.filter((name) => /^argType\d+$/.test(name)).length;
	const returns = body.includes('return ret;');
	if (body.includes('thisWired')) throw new EvalError('The CAD reader asked for a method of a class, which it never did before.');
	return (_name: string, _fail: unknown, call: (...args: unknown[]) => unknown, target: unknown,
		runDestructors: (list: unknown[]) => void, retType: WireType, _class: unknown, ...rest: unknown[]) => {
		const types = rest.slice(0, count) as WireType[];
		return (...args: unknown[]) => {
			// With a list to put them in, every type leaves its clean-up there, and nowhere else.
			const destructors: unknown[] = [];
			const wired = types.map((type, index) => type.toWireType(destructors, args[index]));
			const value = call(target, ...wired);
			runDestructors(destructors);
			return returns ? retType.fromWireType(value) : undefined;
		};
	};
}

/** The library calls a function or a method of JavaScript. */
function methodCaller(names: string[], body: string) {
	const count = names.filter((name) => /^argType\d+$/.test(name)).length;
	const construct = body.includes('new func(');
	const withThis = body.includes('func.call(obj');
	return (retType: WireType, ...rest: unknown[]) => {
		const types = rest.slice(0, count) as WireType[];
		const giveBack = rest[count] as ((type: WireType, destructors: unknown, value: unknown) => unknown) | undefined;
		return (obj: unknown, func: any, destructors: unknown, pointer: number) => {
			let at = pointer;
			const args = types.map((type) => {
				const value = type.readValueFromPointer(at);
				at += type.argPackAdvance;
				return value;
			});
			const value = construct ? new func(...args) : withThis ? func.call(obj, ...args) : func.call(...(args as [unknown]));
			return giveBack?.(retType, destructors, value);
		};
	};
}

export function functionFromKnownText(...text: string[]): unknown {
	const names = text.slice(0, -1), body = text.at(-1) ?? '';
	if (INVOKER.every((name, index) => names[index] === name) && body.startsWith('return function (')) return invoker(names, body);
	if (names[0] === 'retType' && body.startsWith('return function (obj, func, destructorsRef, args) {')) return methodCaller(names, body);
	throw new EvalError('The CAD reader wanted to turn an unknown text into code.');
}

/** Only for a worker that runs nothing but the library: it replaces `Function` there. */
export function forbidTextAsCode(scope: { Function: FunctionConstructor }): void {
	const standIn = functionFromKnownText as unknown as FunctionConstructor;
	Object.defineProperty(standIn, 'prototype', { value: scope.Function.prototype }); // `x instanceof Function` stays true
	scope.Function = standIn;
}
