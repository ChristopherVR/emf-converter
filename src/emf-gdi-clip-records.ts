/**
 * EMF GDI clip-region record handlers: IntersectClipRect, ExcludeClipRect,
 * ExtSelectClipRgn, OffsetClipRgn, plus the shared `gdiCombineClip` helper
 * used by the path clip record too (EMR_SELECTCLIPPATH, which combines the
 * recorded BeginPath/EndPath geometry as a clip shape).
 *
 * @module emf-gdi-clip-records
 */

import {
	combineClip,
	combineClipRegions,
	rectClipShape,
	rectsClipShape,
	reapplyClipRegion,
	translateClipRegion,
	type ClipCombineOp,
	type ClipShape,
	type ClipRegion,
} from './emf-clip-region';
import {
	EMR_INTERSECTCLIPRECT,
	EMR_EXTSELECTCLIPRGN,
	EMR_EXCLUDECLIPRECT,
	EMR_OFFSETCLIPRGN,
	EMR_SETMETARGN,
} from './emf-constants';
import {
	gmx,
	gmy,
	gmw,
	gmh,
	gdiDevicePixelX,
	gdiDevicePixelY,
	gdiDeviceToCanvasX,
	gdiDeviceToCanvasY,
} from './emf-gdi-coord';
import { emfLog } from './emf-logging';
import type { EmfGdiReplayCtx } from './emf-types';

/** GDI paints inside the intersection of its application clip and its meta region. */
export function effectiveGdiClip(rCtx: EmfGdiReplayCtx): ClipRegion {
	return combineClipRegions(rCtx.metaRegion ?? null, rCtx.clipRegion ?? null, 'intersect').region;
}

export function reapplyGdiClip(rCtx: EmfGdiReplayCtx): void {
	reapplyClipRegion(rCtx, effectiveGdiClip(rCtx));
}

/**
 * Combine the tracked clip region with a new device-space shape and rebuild
 * the canvas clip state.
 *
 * Every combination is exact: ops the even-odd tricks cannot express are
 * scan-converted over the canvas (the GDI device surface, which bounds every
 * GDI region anyway), see `combineClip`. Path-bracket clips
 * (EMR_SELECTCLIPPATH) arrive here as recorded shapes too, so they combine
 * like any other region.
 */
export function gdiCombineClip(rCtx: EmfGdiReplayCtx, shape: ClipShape, op: ClipCombineOp): void {
	const res = combineClip(op === 'replace' ? null : (rCtx.clipRegion ?? null), shape, op, {
		x: 0,
		y: 0,
		w: rCtx.canvasW,
		h: rCtx.canvasH,
	});
	if (!res.exact) {
		emfLog(`gdiCombineClip: '${op}' approximated (region exceeds the scanline domain)`);
	}
	rCtx.clipRegion = res.region;
	reapplyGdiClip(rCtx);
}

function readClipRectShape(rCtx: EmfGdiReplayCtx, dataOff: number): ClipShape {
	const { view } = rCtx;
	const left = view.getInt32(dataOff, true);
	const top = view.getInt32(dataOff + 4, true);
	const right = view.getInt32(dataOff + 8, true);
	const bottom = view.getInt32(dataOff + 12, true);
	return rectClipShape(
		gmx(rCtx, left),
		gmy(rCtx, top),
		gmw(rCtx, right - left),
		gmh(rCtx, bottom - top),
	);
}

function handleIntersectClipRect(rCtx: EmfGdiReplayCtx, dataOff: number, recSize: number): boolean {
	if (recSize >= 24) {
		gdiCombineClip(rCtx, readClipRectShape(rCtx, dataOff), 'intersect');
	}
	return true;
}

function handleExcludeClipRect(rCtx: EmfGdiReplayCtx, dataOff: number, recSize: number): boolean {
	if (recSize >= 24) {
		gdiCombineClip(rCtx, readClipRectShape(rCtx, dataOff), 'exclude');
	}
	return true;
}

/** RegionMode (MS-EMF 2.1.29) → boolean combine op. */
export const RGN_MODE_OPS: Record<number, ClipCombineOp> = {
	1: 'intersect', // RGN_AND
	2: 'union', // RGN_OR
	3: 'xor', // RGN_XOR
	4: 'exclude', // RGN_DIFF
	5: 'replace', // RGN_COPY
};

function handleExtSelectClipRgn(rCtx: EmfGdiReplayCtx, dataOff: number, recSize: number): boolean {
	const { view } = rCtx;
	if (recSize < 16) {
		return true;
	}

	const cbRgnData = view.getUint32(dataOff, true);
	const iMode = view.getUint32(dataOff + 4, true);
	const op = RGN_MODE_OPS[iMode];

	if (!op) {
		emfLog(`EMR_EXTSELECTCLIPRGN: unknown RegionMode ${iMode}: ignored`);
		return true;
	}

	if (cbRgnData === 0) {
		// A null region is only meaningful with RGN_COPY: reset to no clip.
		if (op === 'replace') {
			rCtx.clipRegion = null;
			reapplyGdiClip(rCtx);
			emfLog('EMR_EXTSELECTCLIPRGN: RGN_COPY with empty region: clip reset');
		}
		return true;
	}

	// Parse RGNDATAHEADER (32 bytes)
	const rgnStart = dataOff + 8;
	if (cbRgnData < 32) {
		return true;
	}
	const nCount = view.getUint32(rgnStart + 8, true);
	if (nCount === 0) {
		return true;
	}

	// RGNDATA scanline rects are pairwise disjoint, so the shape stays simple.
	// The rects are in device units: GDI records the selected region exactly
	// as passed to ExtSelectClipRgn, unaffected by the world transform or the
	// window/viewport mapping in force (native playback confirms), so they
	// skip the logical-to-device mapping.
	const rects: Array<{ x: number; y: number; w: number; h: number }> = [];
	const rectsStart = rgnStart + 32;
	for (let i = 0; i < nCount; i++) {
		const rOff = rectsStart + i * 16;
		if (rOff + 16 > dataOff + 8 + cbRgnData) {
			break;
		}
		const left = view.getInt32(rOff, true);
		const top = view.getInt32(rOff + 4, true);
		const right = view.getInt32(rOff + 8, true);
		const bottom = view.getInt32(rOff + 12, true);
		const x = gdiDeviceToCanvasX(rCtx, left);
		const y = gdiDeviceToCanvasY(rCtx, top);
		rects.push({
			x,
			y,
			w: gdiDeviceToCanvasX(rCtx, right) - x,
			h: gdiDeviceToCanvasY(rCtx, bottom) - y,
		});
	}
	if (rects.length === 0) {
		return true;
	}

	gdiCombineClip(rCtx, rectsClipShape(rects), op);
	emfLog(`EMR_EXTSELECTCLIPRGN: mode=${iMode} (${op}) with ${rects.length} rect(s)`);
	return true;
}

function handleOffsetClipRgn(rCtx: EmfGdiReplayCtx, dataOff: number, recSize: number): boolean {
	if (recSize >= 16) {
		const dx = rCtx.view.getInt32(dataOff, true);
		const dy = rCtx.view.getInt32(dataOff + 4, true);
		if (rCtx.clipRegion) {
			// The offset is logical: GDI maps it to whole device pixels.
			const px = gdiDevicePixelX(rCtx);
			const py = gdiDevicePixelY(rCtx);
			const ox = Math.round(gmw(rCtx, dx) / px) * px;
			const oy = Math.round(gmh(rCtx, dy) / py) * py;
			rCtx.clipRegion = translateClipRegion(rCtx.clipRegion, ox, oy);
			reapplyGdiClip(rCtx);
			emfLog(`EMR_OFFSETCLIPRGN: clip translated by (${dx},${dy}) logical units`);
		}
	}
	return true;
}

export function handleEmfGdiClipRecord(
	rCtx: EmfGdiReplayCtx,
	recType: number,
	dataOff: number,
	recSize: number,
): boolean {
	switch (recType) {
		case EMR_SETMETARGN:
			// Promote the current intersection and clear only the application clip.
			// The effective clip is unchanged until the next clip operation.
			rCtx.metaRegion = effectiveGdiClip(rCtx);
			rCtx.clipRegion = null;
			return true;
		case EMR_INTERSECTCLIPRECT:
			return handleIntersectClipRect(rCtx, dataOff, recSize);
		case EMR_EXTSELECTCLIPRGN:
			return handleExtSelectClipRgn(rCtx, dataOff, recSize);
		case EMR_EXCLUDECLIPRECT:
			return handleExcludeClipRect(rCtx, dataOff, recSize);
		case EMR_OFFSETCLIPRGN:
			return handleOffsetClipRgn(rCtx, dataOff, recSize);
		default:
			return false;
	}
}
