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

/** The number of entries (calls and their arguments) at which the calls are made without waiting for a read. */
const MAX_LOG = 8_000_000;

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
/** A call with `count` arguments, or for -1 the setting of a property. One object serves all of a kind. */
interface Kind {
	name: string;
	count: number;
}

/**
 * `real` behind a log. `probe` makes a small context to try a font on: a
 * backend may refuse one, and that has to come up where it is set.
 */
export function lazyCanvas(real: CanvasContext, probe: () => CanvasContext | null): CanvasContext {
	const target = real as unknown as Target;
	const lazy: Target = { canvas: (real as { canvas?: unknown }).canvas };
	let log: unknown[] = [];
	/** Gradients and patterns painted with: a change to one is for the calls after it, so the log is played first. */
	const paints = new WeakSet<object>();
	const fonts = new Set<unknown>();
	let trial: Target | null | undefined;

	const play = (): void => {
		const calls = log;
		log = [];
		let round = 0;
		for (let i = 0; i < calls.length; ) {
			checkBudgetAt(++round);
			const { name, count } = calls[i++] as Kind;
			if (count < 0) {
				target[name] = calls[i++];
			} else {
				(target[name] as Call).apply(real, calls.slice(i, i + count));
				i += count;
			}
		}
	};
	const room = (): void => {
		if (log.length > MAX_LOG) {
			// So many that the canvas starts to draw them by itself.
			expectRead(real);
			play();
		}
	};

	for (const name of DEFERRED) {
		const kinds: Kind[] = [];
		lazy[name] = (...args: unknown[]) => {
			log.push((kinds[args.length] ??= { name, count: args.length }));
			for (const arg of args) {
				log.push(Array.isArray(arg) ? [...arg] : arg);
			}
			room();
		};
	}
	for (const name of PROPERTIES) {
		const kind: Kind = { name, count: -1 };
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
				log.push(kind, value);
				room();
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
