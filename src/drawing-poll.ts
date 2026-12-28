/**
 * Keeps the drawing a canvas backend has put off within the time limit.
 *
 * `@napi-rs/canvas` (Skia) records draw calls and rasterises them when the
 * pixels are first needed: 20,000 full-canvas ellipses are recorded in 60 ms
 * and then take 6 seconds in the next read, which nothing can interrupt.
 * {@link pollDrawing} reads one pixel every so many records, so that the work
 * is done, and timed, in small parts. Only a conversion with a `timeoutMs`
 * or `signal` pays for it.
 *
 * A read must not change the picture. After one, the backend applies the
 * active clip again, and an antialiased clip that is not a single rectangle
 * can then get other edge pixels. So nothing is read while such a clip is
 * active ({@link watchClips}).
 *
 * SVG output is not polled: its shadow canvas is rasterised only if something
 * reads it back, and most drawings never do.
 *
 * @module drawing-poll
 */

import { checkBudget, hasBudget } from './abort-budget';
import type { ClipPathCmd } from './emf-clip-region';
import type { CanvasContext } from './emf-types';

/** A read that takes this long (ms) halves the number of draws until the next. */
const SLOW_POLL_MS = 40;
/** A read that takes less than this (ms) doubles it. */
const FAST_POLL_MS = 5;
const MAX_DRAWS_PER_POLL = 256;

/** Kinds of active clips, as bits: axis-parallel rectangles, several whole-pixel rectangles, anything else. */
const CLIP_RECT = 1;
const CLIP_PIXELS = 2;
const CLIP_OTHER = 4;

interface Watched {
	every: number;
	draws: number;
	/** The kinds of clips active now, and at each `save()`. */
	clips: number;
	saved: number[];
	/** What the next `clip()` call clips to, see {@link describeClip}. */
	next: readonly ClipPathCmd[] | null;
}

const watched = new WeakMap<object, Watched>();

/** Tells {@link watchClips} the path of the `clip()` call that follows; any other clip counts as an arbitrary shape. */
export function describeClip(ctx: CanvasContext, cmds: readonly ClipPathCmd[]): void {
	const w = watched.get(ctx);
	if (w) {
		w.next = cmds;
	}
}

/**
 * Makes `ctx`, a new raster canvas on which nothing is saved or clipped, one
 * that {@link pollDrawing} reads, and follows its clips from here on.
 */
export function watchClips(ctx: CanvasContext): void {
	if (typeof ctx.getImageData !== 'function' || typeof ctx.getTransform !== 'function') {
		return;
	}
	const w: Watched = { every: 16, draws: 0, clips: 0, saved: [], next: null };
	const { save, restore, clip } = ctx;
	ctx.save = () => {
		w.saved.push(w.clips);
		save.call(ctx);
	};
	ctx.restore = () => {
		w.clips = w.saved.pop() ?? w.clips;
		restore.call(ctx);
	};
	ctx.clip = ((...args: [CanvasFillRule?]) => {
		w.clips |= clipKind(ctx, w.next);
		w.next = null;
		(clip as (...a: [CanvasFillRule?]) => void).apply(ctx, args);
	}) as typeof clip;
	watched.set(ctx, w);
}

function clipKind(ctx: CanvasContext, cmds: readonly ClipPathCmd[] | null): number {
	const m = ctx.getTransform();
	if (!cmds || m.b !== 0 || m.c !== 0) {
		return CLIP_OTHER;
	}
	if (cmds.length === 1 && cmds[0].op === 'rect') {
		return CLIP_RECT;
	}
	const whole = m.a === 1 && m.d === 1 && Number.isInteger(m.e) && Number.isInteger(m.f);
	const pixels = whole && cmds.every((c) => c.op === 'rect' && Number.isInteger(c.x) && Number.isInteger(c.y) && Number.isInteger(c.w) && Number.isInteger(c.h));
	return pixels ? CLIP_PIXELS : CLIP_OTHER;
}

/** Call after a record (or one of many draws of a record) on `ctx`; throws once the budget is spent. */
export function pollDrawing(ctx: CanvasContext): void {
	const w = hasBudget() ? watched.get(ctx) : undefined;
	if (!w || ++w.draws < w.every || w.clips > CLIP_PIXELS) {
		return;
	}
	w.draws = 0;
	const start = performance.now();
	ctx.getImageData(0, 0, 1, 1);
	const took = performance.now() - start;
	if (took > SLOW_POLL_MS) {
		w.every = Math.max(1, w.every >> 1);
	} else if (took < FAST_POLL_MS) {
		w.every = Math.min(MAX_DRAWS_PER_POLL, w.every * 2);
	}
	checkBudget();
}
