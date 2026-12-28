/**
 * A canvas context that writes its calls down and makes them when the pixels
 * are first needed.
 *
 * SVG output keeps a raster copy of the drawing for the few raster operations
 * that read what is under them. Most drawings have none, yet drawing the copy
 * cost them seconds: a canvas backend draws what it has put off after some
 * thousands of calls by itself. The calls reach the canvas unchanged and in
 * the same order, so it splits its own recording in the same places, and
 * gives the same pixels, as when it is called at once.
 *
 * @module lazy-canvas
 */

import { checkBudgetAt } from './abort-budget';
import { expectRead } from './canvas-meter';
import type { CanvasContext } from './emf-types';

/** The number of numbers in the log (8 bytes each) or of calls (2 bytes) at which the calls are made without waiting for a read. */
const MAX_NUMBERS = 4_000_000;
const MAX_CALLS = 8_000_000;
/** The log grows by blocks, so that a long one is never copied. */
const BITS = 14;
const BLOCK = 1 << BITS;

/** Calls that return nothing and can wait. */
const DEFERRED = [
	'save', 'restore', 'transform', 'setTransform', 'beginPath', 'closePath', 'moveTo', 'lineTo', 'bezierCurveTo', 'quadraticCurveTo',
	'rect', 'ellipse', 'arc', 'arcTo', 'fill', 'stroke', 'clip', 'fillRect', 'strokeRect', 'clearRect', 'fillText', 'setLineDash',
];
const PROPERTIES = [
	'fillStyle', 'strokeStyle', 'lineWidth', 'lineCap', 'lineJoin', 'miterLimit', 'lineDashOffset', 'globalAlpha',
	'globalCompositeOperation', 'font', 'textAlign', 'textBaseline', 'imageSmoothingEnabled',
];
/** Calls that give an answer, or take pixels that the caller may change afterwards. */
const IMMEDIATE = ['getImageData', 'putImageData', 'drawImage', 'isPointInPath', 'getTransform', 'measureText'];

type Call = (...args: unknown[]) => unknown;
type Target = Record<string, unknown>;
/** A call with `count` arguments, or for -1 the setting of a property. Bit i of `others` is set where argument i is not a number. */
interface Kind {
	name: string;
	count: number;
	others: number;
}

/** In place of a block that has been read. A `subarray` would keep the memory it was cut from. */
const NONE = new Uint16Array(0);

/** A list of numbers in blocks of a typed array. */
class Numbers {
	length = 0;
	private readonly blocks: Array<Float64Array | Uint16Array> = [];

	constructor(private readonly block: () => Float64Array | Uint16Array) {}

	push(value: number): void {
		const block = this.length >>> BITS;
		if (block === this.blocks.length) {
			this.blocks.push(this.block());
		}
		this.blocks[block][this.length++ & (BLOCK - 1)] = value;
	}

	/** Item `i`; those before its block are let go. */
	take(i: number): number {
		const at = i >>> BITS;
		const within = i & (BLOCK - 1);
		if (within === 0 && at > 0) {
			this.blocks[at - 1] = NONE;
		}
		return this.blocks[at][within];
	}

	/** Empties it; a single block is kept, because a canvas may be read after every few calls. */
	clear(): void {
		this.length = 0;
		if (this.blocks.length > 1) {
			this.blocks.length = 0;
		}
	}
}

/** The calls in order: what kind each is, its numbers, and its other arguments. */
class Log {
	readonly calls = new Numbers(() => new Uint16Array(BLOCK));
	readonly numbers = new Numbers(() => new Float64Array(BLOCK));
	readonly others: unknown[] = [];

	clear(): void {
		this.calls.clear();
		this.numbers.clear();
		this.others.length = 0;
	}
}

/**
 * `real` behind a log. `probe` makes a small context to try a font on: a
 * backend may refuse one, and that has to come up where it is set.
 */
export function lazyCanvas(real: CanvasContext, probe: () => CanvasContext | null): CanvasContext {
	const target = real as unknown as Target;
	const lazy: Target = { canvas: (real as { canvas?: unknown }).canvas };
	let log = new Log();
	let spare = new Log();
	const kinds: Kind[] = [];
	/** Gradients and patterns painted with: a change to one is for the calls after it, so the log is played first. */
	const paints = new WeakSet<object>();
	const fonts = new Set<unknown>();
	let trial: Target | null | undefined;

	const play = (): void => {
		const played = log;
		const { calls, numbers, others } = played;
		log = spare;
		spare = played;
		let number = 0;
		let other = 0;
		let last = -1;
		let method: Call | undefined;
		try {
			for (let i = 0; i < calls.length; i++) {
				checkBudgetAt(i + 1);
				const id = calls.take(i);
				const { name, count, others: mask } = kinds[id];
				if (count < 0) {
					target[name] = others[other++];
					continue;
				}
				if (id !== last) {
					method = target[name] as Call;
					last = id;
				}
				if (count === 2 && mask === 0) {
					// Nearly always a point, and there may be millions.
					const x = numbers.take(number++);
					method!.call(real, x, numbers.take(number++));
					continue;
				}
				const args: unknown[] = [];
				for (let k = 0; k < count; k++) {
					args.push(mask & (1 << k) ? others[other++] : numbers.take(number++));
				}
				method!.apply(real, args);
			}
		} finally {
			played.clear();
		}
	};
	/** Notes a call; `ids` are the kinds of this name that were seen. */
	const note = (ids: number[], name: string, count: number, mask: number): number => {
		let id = ids.find((seen) => kinds[seen].count === count && kinds[seen].others === mask);
		if (id === undefined) {
			id = kinds.push({ name, count, others: mask }) - 1;
			ids.push(id);
		}
		record(id);
		return id;
	};
	const record = (id: number): void => {
		log.calls.push(id);
		if (log.numbers.length > MAX_NUMBERS || log.calls.length > MAX_CALLS || log.others.length > MAX_NUMBERS) {
			// So many that the canvas starts to draw them by itself.
			expectRead(real);
			play();
		}
	};

	for (const name of DEFERRED) {
		const ids: number[] = [];
		const noteAll = (args: unknown[]): number => {
			let mask = 0;
			for (let k = 0; k < args.length; k++) {
				const arg = args[k];
				if (typeof arg === 'number') {
					log.numbers.push(arg);
				} else {
					mask |= 1 << k;
					log.others.push(Array.isArray(arg) ? [...arg] : arg);
				}
			}
			return note(ids, name, args.length, mask);
		};
		/** The kind of a call with two numbers, which takes no list of arguments from its second time on. */
		let point = -1;
		lazy[name] = function (x: unknown, y: unknown): void {
			if (arguments.length !== 2 || typeof x !== 'number' || typeof y !== 'number') {
				noteAll([...arguments]);
			} else if (point < 0) {
				point = noteAll([x, y]);
			} else {
				log.numbers.push(x);
				log.numbers.push(y);
				record(point);
			}
		};
	}
	for (const name of PROPERTIES) {
		const ids: number[] = [];
		Object.defineProperty(lazy, name, {
			set(value: unknown) {
				if (name === 'font' && !fonts.has(value)) {
					trial = trial === undefined ? (probe() as unknown as Target | null) : trial;
					(trial ?? target).font = value;
					fonts.add(value);
				}
				if (typeof value === 'object' && value) {
					paints.add(value);
				}
				log.others.push(value);
				note(ids, name, -1, 0);
			},
		});
	}
	for (const name of IMMEDIATE) {
		if (typeof target[name] === 'function') {
			lazy[name] = (...args: unknown[]) => {
				if (name === 'getImageData') {
					expectRead(real);
				}
				play();
				return (target[name] as Call).apply(real, args);
			};
		}
	}
	for (const name of ['createLinearGradient', 'createRadialGradient', 'createPattern']) {
		lazy[name] = (...args: unknown[]) => {
			const paint = (target[name] as Call).apply(real, args) as Target | null;
			const change = name === 'createPattern' ? 'setTransform' : 'addColorStop';
			const native = paint?.[change] as Call | undefined;
			if (paint && native) {
				paint[change] = (...values: unknown[]) => {
					if (paints.has(paint)) {
						play();
					}
					return native.apply(paint, values);
				};
			}
			return paint;
		};
	}
	return lazy as unknown as CanvasContext;
}
