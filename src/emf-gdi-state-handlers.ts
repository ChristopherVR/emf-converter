/**
 * EMF GDI state record handlers: save/restore and drawing-mode settings.
 *
 * Coordinate/transform records are delegated to ./emf-gdi-transform-handlers.
 * Object creation/selection records are delegated to ./emf-gdi-object-handlers.
 */

import { reapplyGdiClip } from './emf-gdi-clip-records';
import {
	EMR_SAVEDC,
	EMR_RESTOREDC,
	EMR_SETTEXTCOLOR,
	EMR_SETBKCOLOR,
	EMR_SETBKMODE,
	EMR_SETPOLYFILLMODE,
	EMR_SETROP2,
	EMR_SETSTRETCHBLTMODE,
	EMR_SETBRUSHORGEX,
	EMR_SETMITERLIMIT,
	EMR_SETARCDIRECTION,
	EMR_SETTEXTALIGN,
} from './emf-constants';
import { handleEmfGdiMiscRecord } from './emf-gdi-misc-records';
import { handleEmfObjectRecord } from './emf-gdi-object-handlers';
import { handleEmfPaletteRecord, readRawColorRef, resolveColorRef, setColorRefSlot } from './emf-gdi-palette';
import { handleEmfTransformRecord } from './emf-gdi-transform-handlers';
import type { EmfGdiReplayCtx } from './emf-types';
import { cloneState } from './emf-types';
import { readFiniteFloats } from './read-float';

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------

export function handleEmfGdiStateRecord(
	rCtx: EmfGdiReplayCtx,
	recType: number,
	_offset: number,
	dataOff: number,
	recSize: number,
): boolean {
	// Delegate to coordinate / world-transform handler
	if (handleEmfTransformRecord(rCtx, recType, dataOff, recSize)) {
		return true;
	}

	// Delegate to object creation / selection / deletion handler
	if (handleEmfObjectRecord(rCtx, recType, dataOff, recSize)) {
		return true;
	}

	// Palettes, and the state/informational records with no drawing of their own
	if (handleEmfPaletteRecord(rCtx, recType, dataOff, recSize) || handleEmfGdiMiscRecord(rCtx, recType, dataOff, recSize)) {
		return true;
	}

	const { ctx, view, state } = rCtx;

	switch (recType) {
		// ---- save / restore ----
		case EMR_SAVEDC: {
			// Unwind clip saves so the DC save() captures the pre-clip canvas
			// state, snapshot the tracked clip region, then re-apply the clip on
			// top of the fresh DC bracket.
			while (rCtx.clipSaveDepth > 0) {
				ctx.restore();
				rCtx.clipSaveDepth--;
			}
			rCtx.clipStack ??= [];
			rCtx.clipStack.push({ region: rCtx.clipRegion ?? null, metaRegion: rCtx.metaRegion ?? null });
			rCtx.mappingStack ??= [];
			rCtx.mappingStack.push({
				mapMode: rCtx.mapMode,
				windowOrg: { ...rCtx.windowOrg },
				windowExt: { ...rCtx.windowExt },
				viewportOrg: { ...rCtx.viewportOrg },
				viewportExt: { ...rCtx.viewportExt },
				useMappingMode: rCtx.useMappingMode,
			});
			rCtx.stateStack.push(cloneState(state));
			ctx.save();
			reapplyGdiClip(rCtx);
			return true;
		}
		case EMR_RESTOREDC: {
			if (recSize >= 12) {
				// Positive values address a 1-based save level; negative values are
				// relative to the current level (-1 = most recent SaveDC). Convert to
				// the 1-based level so `restored` pops the addressed snapshot itself.
				let rel = view.getInt32(dataOff, true);
				if (rel < 0) {
					rel = rCtx.stateStack.length + rel + 1;
				}
				// Invalid levels fail without modifying any saved state or clip.
				if (rel < 1 || rel > rCtx.stateStack.length) {
					return true;
				}
				while (rCtx.clipSaveDepth > 0) {
					ctx.restore();
					rCtx.clipSaveDepth--;
				}
				while (rCtx.stateStack.length > rel) {
					rCtx.stateStack.pop();
					rCtx.clipStack?.pop();
					rCtx.mappingStack?.pop();
					ctx.restore();
				}
				const restored = rCtx.stateStack.pop();
				if (restored) {
					const clipSnapshot = rCtx.clipStack?.pop();
					const mappingSnapshot = rCtx.mappingStack?.pop();
					Object.assign(state, restored);
					if (mappingSnapshot) {
						Object.assign(rCtx, mappingSnapshot);
					}
					ctx.restore();
					// Restore the clip that was active when the DC was saved.
					rCtx.clipRegion = clipSnapshot?.region ?? null;
					rCtx.metaRegion = clipSnapshot?.metaRegion ?? null;
					reapplyGdiClip(rCtx);
				}
			}
			return true;
		}

		// ---- drawing mode / color settings ----
		case EMR_SETTEXTCOLOR: {
			if (recSize >= 12) {
				const raw = readRawColorRef(view, dataOff);
				state.textColor = resolveColorRef(state, raw);
				setColorRefSlot(state, 'text', raw);
			}
			return true;
		}
		case EMR_SETBKCOLOR: {
			if (recSize >= 12) {
				const raw = readRawColorRef(view, dataOff);
				state.bkColor = resolveColorRef(state, raw);
				setColorRefSlot(state, 'bk', raw);
			}
			return true;
		}
		case EMR_SETBKMODE: {
			if (recSize >= 12) {
				state.bkMode = view.getUint32(dataOff, true);
			}
			return true;
		}
		case EMR_SETPOLYFILLMODE: {
			if (recSize >= 12) {
				state.polyFillMode = view.getUint32(dataOff, true);
			}
			return true;
		}
		case EMR_SETROP2: {
			if (recSize >= 12) {
				state.rop2 = view.getUint32(dataOff, true);
			}
			return true;
		}
		case EMR_SETSTRETCHBLTMODE: {
			if (recSize >= 12) {
				state.stretchBltMode = view.getUint32(dataOff, true);
			}
			return true;
		}
		case EMR_SETBRUSHORGEX: {
			if (recSize >= 16) {
				state.brushOrgX = view.getInt32(dataOff, true);
				state.brushOrgY = view.getInt32(dataOff + 4, true);
			}
			return true;
		}
		case EMR_SETMITERLIMIT: {
			// Windows records the limit as a 32-bit float (the GDI API's type).
			if (recSize >= 12) {
				const limit = readFiniteFloats(view, dataOff, 1)?.[0];
				state.miterLimit = limit !== undefined && limit >= 1 ? limit : Math.max(1, view.getUint32(dataOff, true));
			}
			return true;
		}
		case EMR_SETARCDIRECTION: {
			if (recSize >= 12) {
				state.arcDirection = view.getUint32(dataOff, true) === 2 ? 2 : 1;
			}
			return true;
		}
		case EMR_SETTEXTALIGN: {
			if (recSize >= 12) {
				state.textAlign = view.getUint32(dataOff, true);
			}
			return true;
		}

		default:
			return false;
	}
}
