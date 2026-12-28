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
 * A read must not change the picture, but under a clip it can. The backend
 * splits its recording there and applies the clip again: fractional edges
 * get other pixels, and nested clips can even let shapes out. It also splits
 * a recording by itself after every 32 MB, and a read moves those places, so
 * a read with no clip active can still change what is drawn under a clip
 * later. So a drawing that sets a clip anywhere is not read at all
 * ({@link hasClipRecords}), and no drawing is read while replay clips to a
 * shape for its own use. What such a drawing puts off is estimated instead
 * (`canvas-meter.ts`).
 *
 * SVG output is not polled: its shadow canvas is called only when something
 * reads it back (`lazy-canvas.ts`), and most drawings never do.
 *
 * @module drawing-poll
 */

import { checkBudget, hasBudget } from './abort-budget';
import {
	EMFPLUS_OBJECT,
	EMFPLUS_OBJECTTYPE_IMAGE,
	EMFPLUS_OFFSETCLIP,
	EMFPLUS_SETCLIPRECT,
	EMFPLUS_SETTSCLIP,
	EMFPLUS_SIGNATURE,
	EMR_COMMENT,
	EMR_EXCLUDECLIPRECT,
	EMR_EXTSELECTCLIPRGN,
	EMR_INTERSECTCLIPRECT,
	EMR_OFFSETCLIPRGN,
	EMR_SELECTCLIPPATH,
	EMR_SETMETARGN,
	META_CREATEREGION,
	META_EXCLUDECLIPRECT,
	META_INTERSECTCLIPRECT,
	META_OFFSETCLIPRGN,
	META_SELECTCLIPREGION,
} from './emf-constants';
import type { CanvasContext } from './emf-types';

/** A read that takes this long (ms) halves the number of draws until the next. */
const SLOW_POLL_MS = 40;
/** A read that takes less than this (ms) doubles it. */
const FAST_POLL_MS = 5;
const MAX_DRAWS_PER_POLL = 256;

const EMF_CLIPS = new Set([EMR_OFFSETCLIPRGN, EMR_SETMETARGN, EMR_EXCLUDECLIPRECT, EMR_INTERSECTCLIPRECT, EMR_SELECTCLIPPATH, EMR_EXTSELECTCLIPRGN]);
// Selecting a region into the device context clips to it, so a region is taken for a clip.
const WMF_CLIPS = new Set([META_OFFSETCLIPRGN, META_EXCLUDECLIPRECT, META_INTERSECTCLIPRECT, META_SELECTCLIPREGION, META_CREATEREGION]);

/** Whether the EMF in `view` has a record that sets or moves a clip, or an EMF+ picture that is itself a metafile (which is clipped to its frame). */
export function hasClipRecords(view: DataView): boolean {
	for (let off = 0; off + 8 <= view.byteLength; ) {
		const type = view.getUint32(off, true);
		const size = view.getUint32(off + 4, true);
		if (size < 8) {
			return false;
		}
		const end = Math.min(view.byteLength, off + size);
		if (EMF_CLIPS.has(type) || (type === EMR_COMMENT && hasPlusClips(view, off + 12, end))) {
			return true;
		}
		off += size;
	}
	return false;
}

function hasPlusClips(view: DataView, start: number, end: number): boolean {
	if (start + 4 > end || view.getUint32(start, true) !== EMFPLUS_SIGNATURE) {
		return false;
	}
	for (let off = start + 4; off + 12 <= end; ) {
		const type = view.getUint16(off, true);
		const flags = view.getUint16(off + 2, true);
		if ((type >= EMFPLUS_SETCLIPRECT && type <= EMFPLUS_OFFSETCLIP) || type === EMFPLUS_SETTSCLIP) {
			return true;
		}
		if (type === EMFPLUS_OBJECT && ((flags >> 8) & 0x7f) === EMFPLUS_OBJECTTYPE_IMAGE) {
			// Version, then the image's type; the first part of a split object starts with its total size.
			const kind = off + 16 + (flags & 0x8000 ? 4 : 0);
			if (kind + 4 <= end && view.getUint32(kind, true) === 2) {
				return true;
			}
		}
		off += Math.max(12, view.getUint32(off + 4, true));
	}
	return false;
}

/** The same for the records of a WMF from `start` on. */
export function hasWmfClipRecords(view: DataView, start: number): boolean {
	for (let off = start; off + 6 <= view.byteLength; ) {
		const size = view.getUint32(off, true) * 2;
		if (size < 6) {
			return false;
		}
		if (WMF_CLIPS.has(view.getUint16(off + 4, true))) {
			return true;
		}
		off += size;
	}
	return false;
}

interface Watched {
	every: number;
	draws: number;
	/** Whether a clip is active now, and at each `save()`. */
	clipped: boolean;
	saved: boolean[];
}

const watched = new WeakMap<object, Watched>();

/**
 * Makes `ctx`, a new raster canvas on which nothing is saved or clipped, one
 * that {@link pollDrawing} reads, and follows its clips from here on.
 */
export function watchDrawing(ctx: CanvasContext): void {
	if (typeof ctx.getImageData !== 'function') {
		return;
	}
	const w: Watched = { every: 16, draws: 0, clipped: false, saved: [] };
	const { save, restore, clip } = ctx;
	ctx.save = () => {
		w.saved.push(w.clipped);
		save.call(ctx);
	};
	ctx.restore = () => {
		w.clipped = w.saved.pop() ?? w.clipped;
		restore.call(ctx);
	};
	ctx.clip = ((...args: [CanvasFillRule?]) => {
		w.clipped = true;
		(clip as (...a: [CanvasFillRule?]) => void).apply(ctx, args);
	}) as typeof clip;
	watched.set(ctx, w);
}

/** Call after a record (or one of many draws of a record) on `ctx`; throws once the budget is spent. */
export function pollDrawing(ctx: CanvasContext): void {
	const w = hasBudget() ? watched.get(ctx) : undefined;
	if (!w || ++w.draws < w.every || w.clipped) {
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
