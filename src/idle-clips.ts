/**
 * Leaves out clips that nothing is drawn under.
 *
 * Replay applies the whole clip again at every record that changes, saves or
 * restores it. A browser canvas records each of those calls until it draws,
 * so 4,000 clip records that each add a shape were millions of calls and
 * gigabytes. Here `save()` and what follows it wait until something is drawn;
 * a `restore()` that comes first takes them back.
 *
 * Only for a browser. `@napi-rs/canvas` drops such calls itself, and splits
 * its recording by the number of calls, which must stay as it is for the
 * pixels under a clip to stay the same (see `drawing-poll.ts`).
 *
 * @module idle-clips
 */

import { checkBudgetAt } from './abort-budget';
import type { CanvasContext } from './emf-types';

/** Calls that only change the state that `save()` keeps. */
const STATE = new Set(['save', 'clip', 'transform', 'setTransform', 'resetTransform', 'translate', 'scale', 'rotate']);
/** Calls that build the current path, which `restore()` does not bring back. */
const PATH = new Set(['beginPath', 'closePath', 'moveTo', 'lineTo', 'bezierCurveTo', 'quadraticCurveTo', 'rect', 'roundRect', 'ellipse', 'arc', 'arcTo']);

type Call = [name: string, args: unknown[]];
/** The name of an entry that holds calls to build the current path again, where those that did were taken back. */
const AGAIN = '';

export function dropIdleClips(ctx: CanvasContext): void {
	const target = ctx as unknown as Record<string, unknown>;
	const native = new Map<string, (...args: unknown[]) => unknown>();
	let waiting: Call[] = [];
	/** Where in `waiting` each `save()` is. */
	let saves: number[] = [];
	/** The calls in the {@link AGAIN} entries, until the next `beginPath()` makes them needless. */
	let again: Call[][] = [];

	const make = (calls: Call[]): void => {
		let round = 0;
		for (const [name, args] of calls) {
			checkBudgetAt(++round);
			if (name === AGAIN) {
				make(args as Call[]);
			} else {
				native.get(name)?.apply(ctx, args);
			}
		}
	};
	const play = (): void => {
		if (waiting.length === 0) {
			return;
		}
		const calls = waiting;
		[waiting, saves, again] = [[], [], []];
		make(calls);
	};
	const newPath = (): void => {
		for (const calls of again) {
			calls.length = 0;
		}
		again = [];
		while (waiting.length > 0 && waiting[waiting.length - 1][0] === AGAIN) {
			waiting.pop();
		}
	};
	const restore = (): void => {
		const start = saves.pop();
		if (start === undefined) {
			play();
			native.get('restore')?.apply(ctx);
			return;
		}
		const taken = waiting.splice(start);
		const begin = taken.map(([name]) => name).lastIndexOf('beginPath');
		const rest = taken.filter(([name], i) => name !== 'clip' && (i >= begin || STATE.has(name)));
		if (rest.some(([name, args]) => PATH.has(name) || (name === AGAIN && args.length > 0))) {
			rest.push(['restore', []]);
			again.push(rest);
			waiting.push([AGAIN, rest]);
		}
	};

	for (let owner = target; owner && owner !== Object.prototype; owner = Object.getPrototypeOf(owner) as Record<string, unknown>) {
		for (const [name, property] of Object.entries(Object.getOwnPropertyDescriptors(owner))) {
			if (name === 'constructor' || native.has(name)) {
				continue;
			}
			const { get, set, value } = property;
			if (set) {
				native.set(name, set);
				Object.defineProperty(target, name, {
					configurable: true,
					get: get && (() => get.call(ctx) as unknown),
					set(to: unknown) {
						play();
						set.call(ctx, to);
					},
				});
			} else if (typeof value === 'function') {
				const method = value as (...args: unknown[]) => unknown;
				native.set(name, method);
				target[name] = (...args: unknown[]): unknown => {
					if (name === 'restore') {
						return restore();
					}
					if (name === 'beginPath') {
						newPath();
					}
					// Before the first save() there is nothing that could be taken back.
					if (name === 'save') {
						saves.push(waiting.length);
					} else if (saves.length === 0 || !(STATE.has(name) || PATH.has(name))) {
						play();
						return method.apply(ctx, args);
					}
					waiting.push([name, args]);
					return undefined;
				};
			}
		}
	}
}
