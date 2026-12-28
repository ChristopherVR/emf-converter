/**
 * Main EMF GDI record replay loop.
 *
 * Reads EMF records sequentially, dispatches them to the appropriate handler
 * modules, and returns any deferred image draws for post-processing.
 */

import {
	EMR_HEADER,
	EMR_EOF,
	EMR_COMMENT,
	EMR_SETICMMODE,
	EMR_SETLAYOUT,
	EMR_SAVEDC,
	EMR_RESTOREDC,
	EMFPLUS_SIGNATURE,
	EMR_COMMENT_PUBLIC_SIGNATURE,
	MAX_RECORDS_DEFAULT,
	MAX_RECORDS_EMFPLUS_DEFAULT,
} from './emf-constants';
import { handleEmfGdiDrawRecord } from './emf-gdi-draw-handlers';
import { handleEmfGdiPolyPathRecord } from './emf-gdi-poly-path-handlers';
import { flushRasterLayer, isLayerSafeRecord } from './emf-gdi-raster-layer';
import { handleEmfGdiStateRecord } from './emf-gdi-state-handlers';
import { parseEmfHeader } from './emf-header-parser';
import { DEBUG_EMF, emfLog } from './emf-logging';
import { registerNestedMetafileReplayer } from './emf-plus-draw-image';
import { replayEmfPlusRecordsSteps } from './emf-plus-replay';
import { checkBudget, leaveOutRecord, runToEnd, yieldDue } from './abort-budget';
import { pollDrawing } from './drawing-poll';
import type {
	CanvasContext,
	EmfBounds,
	EmfGdiReplayCtx,
	DeferredImageDraw,
	GdiObject,
	DrawState,
	ReplayOptions,
	TransformMatrix,
} from './emf-types';
import { cloneState, defaultState, createEmfPlusState } from './emf-types';

// ---------------------------------------------------------------------------
// GDI record name lookup (for debug logging)
// ---------------------------------------------------------------------------

const GDI_NAMES: Record<number, string> = {
	1: 'EMR_HEADER',
	2: 'EMR_POLYBEZIER',
	3: 'EMR_POLYGON',
	4: 'EMR_POLYLINE',
	5: 'EMR_POLYBEZIERTO',
	6: 'EMR_POLYLINETO',
	14: 'EMR_EOF',
	27: 'EMR_MOVETOEX',
	37: 'EMR_SELECTOBJECT',
	38: 'EMR_CREATEPEN',
	39: 'EMR_CREATEBRUSHINDIRECT',
	40: 'EMR_DELETEOBJECT',
	42: 'EMR_ELLIPSE',
	43: 'EMR_RECTANGLE',
	54: 'EMR_LINETO',
	59: 'EMR_BEGINPATH',
	60: 'EMR_ENDPATH',
	62: 'EMR_FILLPATH',
	63: 'EMR_STROKEANDFILLPATH',
	64: 'EMR_STROKEPATH',
	70: 'EMR_COMMENT',
	76: 'EMR_BITBLT',
	81: 'EMR_STRETCHDIBITS',
	84: 'EMR_EXTTEXTOUTW',
	85: 'EMR_POLYBEZIER16',
	86: 'EMR_POLYGON16',
	87: 'EMR_POLYLINE16',
	88: 'EMR_POLYBEZIERTO16',
	91: 'EMR_POLYPOLYGON16',
};

// ---------------------------------------------------------------------------
// Main replay function
// ---------------------------------------------------------------------------

export function replayEmfRecords(
	view: DataView,
	ctx: CanvasContext,
	bounds: EmfBounds,
	canvasW: number,
	canvasH: number,
	dpiScale: number = 1,
	replayOptions: ReplayOptions = {},
): DeferredImageDraw[] {
	return runToEnd(replayEmfRecordsSteps(view, ctx, bounds, canvasW, canvasH, dpiScale, replayOptions));
}

/**
 * {@link replayEmfRecords} as a generator that yields between records once
 * the conversion's time slice is used up (see `abort-budget.ts`); the
 * converter drives it with `runSliced` so an abort signal can fire mid-replay.
 */
export function* replayEmfRecordsSteps(
	view: DataView,
	ctx: CanvasContext,
	bounds: EmfBounds,
	canvasW: number,
	canvasH: number,
	dpiScale: number = 1,
	replayOptions: ReplayOptions = {},
): Generator<void, DeferredImageDraw[]> {
	if (DEBUG_EMF) {
		emfLog(
			`replayEmfRecords: bounds=(${bounds.left},${bounds.top})→(${bounds.right},${bounds.bottom}), canvas=${canvasW}×${canvasH}`,
		);
	}

	const allDeferredImages: DeferredImageDraw[] = [];
	const emfPlusState = createEmfPlusState();
	const maxRecords = replayOptions.maxRecords ?? MAX_RECORDS_DEFAULT;
	const maxRecordsEmfPlus = replayOptions.maxRecordsEmfPlus ?? MAX_RECORDS_EMFPLUS_DEFAULT;

	const logicalW = bounds.right - bounds.left || 1;
	const logicalH = bounds.bottom - bounds.top || 1;
	const sx = canvasW / logicalW;
	const sy = canvasH / logicalH;
	// EMF+ coordinates are reference-device pixels, the same space as the
	// header bounds: map them onto the canvas exactly as the GDI records are
	// (bounds' top-left to the canvas origin, bounds scaled to the canvas).
	// The EMF+ world matrix already carries `dpiScale`, so only the part of
	// the canvas scale beyond it (a maxWidth/maxHeight fit) is added here.
	const plusScale = dpiScale > 0 ? dpiScale : 1;
	emfPlusState.imageCache = replayOptions.imageCache;
	emfPlusState.gdiAntialias = replayOptions.gdiAntialias;
	emfPlusState.codePages = replayOptions.codePages;
	emfPlusState.baseTransform = replayOptions.plusBaseTransform ?? [
		sx / plusScale,
		0,
		0,
		sy / plusScale,
		-bounds.left * sx,
		-bounds.top * sy,
	];
	emfPlusState.nestingDepth = replayOptions.nestingDepth;
	if (DEBUG_EMF) {
		emfLog(
			`replayEmfRecords: logical=${logicalW}×${logicalH}, scale=(${sx.toFixed(4)},${sy.toFixed(4)})`,
		);
	}

	// Build the replay context
	const rCtx: EmfGdiReplayCtx = {
		ctx,
		view,
		objectTable: new Map<number, GdiObject>(),
		state: { ...defaultState(), fontFamilyMap: replayOptions.fontFamilyMap },
		stateStack: [] as DrawState[],
		inPath: false,
		// GDI's defaults: both origins at 0 and a 1:1 window/viewport ratio.
		// The window/viewport mapping yields device units, placed on the
		// canvas like every other device coordinate (bounds' top-left to the
		// canvas origin, scaled by sx/sy); see `deviceToCanvas`.
		windowOrg: { x: 0, y: 0 },
		windowExt: { cx: 1, cy: 1 },
		viewportOrg: { x: 0, y: 0 },
		viewportExt: { cx: 1, cy: 1 },
		mapMode: 1, // MM_TEXT: the default DC uses one-to-one page/device units.
		useMappingMode: false,
		deviceToCanvas: true,
		clipSaveDepth: 0,
		bounds,
		canvasW,
		canvasH,
		sx,
		sy,
		pathCmds: [],
		gdiAntialias: replayOptions.gdiAntialias,
		fonts: replayOptions.fonts,
		codePages: replayOptions.codePages,
	};

	let offset = 0;
	const maxOffset = view.byteLength;
	let recordCount = 0;
	let emfPlusCommentCount = 0;
	const gdiRecordTypes = DEBUG_EMF ? new Map<number, number>() : undefined;

	while (offset + 8 <= maxOffset && recordCount < maxRecords) {
		checkBudget();
		pollDrawing(ctx);
		if (yieldDue()) {
			yield;
		}
		const recType = view.getUint32(offset, true);
		const recSize = view.getUint32(offset + 4, true);
		if (recSize < 8 || offset + recSize > maxOffset) {
			break;
		}
		recordCount++;

		const dataOff = offset + 8;
		if (gdiRecordTypes) gdiRecordTypes.set(recType, (gdiRecordTypes.get(recType) ?? 0) + 1);

		// --- inlined records (comment, EOF, ignored) ---
		if (recType === EMR_COMMENT) {
			if (recSize >= 16) {
				const commentDataSize = view.getUint32(dataOff, true);
				const sig = view.getUint32(dataOff + 4, true);
				if (sig === EMFPLUS_SIGNATURE && commentDataSize > 4) {
					flushRasterLayer(rCtx);
					if (DEBUG_EMF) {
						emfPlusCommentCount++;
						emfLog(
							`replayEmfRecords: EMF+ comment #${emfPlusCommentCount} at offset 0x${offset.toString(16)}, dataSize=${commentDataSize}`,
						);
					}
					const deferred = yield* replayEmfPlusRecordsSteps(
						view,
						dataOff + 8,
						commentDataSize - 4,
						ctx,
						canvasW,
						canvasH,
						emfPlusState,
						dpiScale,
						maxRecordsEmfPlus,
						replayOptions.fontFamilyMap,
						replayOptions.textureCache,
						replayOptions.fonts,
					);
					if (DEBUG_EMF) {
						emfLog(
							`replayEmfRecords: EMF+ comment #${emfPlusCommentCount} returned ${deferred.length} deferred images`,
						);
					}
					allDeferredImages.push(...deferred);
				} else if (DEBUG_EMF) {
					if (sig === EMR_COMMENT_PUBLIC_SIGNATURE) {
						emfLog(
							`replayEmfRecords: EMR_COMMENT_PUBLIC at offset 0x${offset.toString(16)}, size=${commentDataSize}`,
						);
					} else {
						emfLog(
							`replayEmfRecords: EMR_COMMENT (sig=0x${sig.toString(16).padStart(8, '0')}) at offset 0x${offset.toString(16)}, size=${commentDataSize}`,
						);
					}
				}
			}
			offset += recSize;
			continue;
		}

		if (recType === EMR_EOF) {
			if (gdiRecordTypes) {
				emfLog(`replayEmfRecords: EMR_EOF reached after ${recordCount} records`);
				const summary: string[] = [];
				for (const [type, count] of gdiRecordTypes) {
					summary.push(`${GDI_NAMES[type] ?? `0x${type.toString(16)}`}:${count}`);
				}
				emfLog('replayEmfRecords: GDI record summary:', summary.join(', '));
				emfLog(
					`replayEmfRecords: total deferred images = ${allDeferredImages.length}, EMF+ object table size = ${emfPlusState.objectTable.size}`,
				);
			}
			break;
		}

		// Ignored records: safe to skip
		if (
			recType === EMR_SETICMMODE ||
			recType === EMR_SETLAYOUT ||
			recType === EMR_HEADER
		) {
			offset += recSize;
			continue;
		}

		// Pending exact GDI pixels must reach the canvas before anything that
		// draws another way or changes the clip.
		if (!isLayerSafeRecord(recType)) {
			flushRasterLayer(rCtx);
		}
		if (replayOptions.gdiDrawing === false) {
			offset += recSize;
			continue;
		}

		// A dual-mode metafile carries the picture twice: as EMF+ and as a
		// classic EMF fallback for readers without EMF+ support. Like GDI+,
		// play only the EMF+ stream; the fallback's EMF records reach the
		// canvas only after an EmfPlusGetDC (drawing done through an HDC).
		// State-only records still update the DC so a later GetDC run sees
		// the objects and mapping it expects. SaveDC/RestoreDC bracket the
		// DC alone (not the canvas state the EMF+ stream owns), so that the
		// mapping a fallback block sets inside its own SaveDC/RestoreDC does
		// not reach the GetDC run after it.
		if (emfPlusState.dualMode && !emfPlusState.gdiPassthrough) {
			if (recType === EMR_SAVEDC) {
				saveSkippedDc(rCtx);
			} else if (recType === EMR_RESTOREDC) {
				if (recSize >= 12) {
					restoreSkippedDc(rCtx, view.getInt32(dataOff, true));
				}
			} else {
				handleEmfGdiStateRecord(rCtx, recType, offset, dataOff, recSize);
			}
			offset += recSize;
			continue;
		}

		// --- delegate to handler modules ---
		try {
			const handled =
				handleEmfGdiStateRecord(rCtx, recType, offset, dataOff, recSize) ||
				handleEmfGdiDrawRecord(rCtx, recType, offset, dataOff, recSize) ||
				handleEmfGdiPolyPathRecord(rCtx, recType, offset, dataOff, recSize);

			if (!handled) {
				console.warn(`[emf-converter] Unhandled EMR record type: ${recType}`);
			}
		} catch (error) {
			leaveOutRecord(ctx, error);
		}

		offset += recSize;
	}

	flushRasterLayer(rCtx);

	if (recordCount >= maxRecords) {
		console.warn(
			`[emf-converter] EMF record limit reached (${maxRecords}). Output may be incomplete.`,
		);
	}

	if (replayOptions.nestingDepth) {
		// A nested metafile draws into its parent's context: pop every canvas
		// save() its records left open (clip brackets, unmatched SaveDC), so
		// the parent's own save/restore pairs stay balanced.
		let open = emfPlusState.clipSaveDepth + rCtx.clipSaveDepth + rCtx.stateStack.length;
		while (open-- > 0) {
			ctx.restore();
		}
	}

	return allDeferredImages;
}

/** EMR_SAVEDC in the skipped fallback of a dual-mode file: snapshots the DC only. */
function saveSkippedDc(rCtx: EmfGdiReplayCtx): void {
	rCtx.skippedDcStack ??= [];
	rCtx.skippedDcStack.push({
		state: cloneState(rCtx.state),
		mapping: {
			mapMode: rCtx.mapMode,
			windowOrg: { ...rCtx.windowOrg },
			windowExt: { ...rCtx.windowExt },
			viewportOrg: { ...rCtx.viewportOrg },
			viewportExt: { ...rCtx.viewportExt },
			useMappingMode: rCtx.useMappingMode,
		},
	});
}

/**
 * EMR_RESTOREDC in the skipped fallback of a dual-mode file: restores the DC
 * saved by {@link saveSkippedDc} at that level (negative = relative to the
 * newest); a level with no such save is ignored, as GDI fails it.
 */
function restoreSkippedDc(rCtx: EmfGdiReplayCtx, level: number): void {
	const stack = rCtx.skippedDcStack ?? [];
	const at = level < 0 ? stack.length + level : level - 1;
	if (at < 0 || at >= stack.length) {
		return;
	}
	const saved = stack[at];
	stack.length = at;
	Object.assign(rCtx.state, saved.state);
	Object.assign(rCtx, saved.mapping);
}

/**
 * Replays an EMF (EMF+ records included) nested in an EMF+ `DrawImage`
 * straight into the parent replay's context, with `toCanvas` mapping the
 * nested metafile's device pixels (its `DrawImage` source rectangle
 * space) onto the canvas. An axis-aligned mapping is expressed through
 * the GDI replay's own bounds-to-canvas scale, so GDI records land
 * exactly as well; a rotated or sheared one replays the EMF+ stream only.
 * Returns the nested draw's deferred images, or `null` when the bytes are
 * not an EMF.
 */
export function replayNestedEmf(
	bytes: ArrayBuffer,
	ctx: CanvasContext,
	canvasW: number,
	canvasH: number,
	toCanvas: TransformMatrix,
	options: ReplayOptions,
): DeferredImageDraw[] | null {
	const view = new DataView(bytes);
	const header = parseEmfHeader(view);
	if (!header) {
		return null;
	}
	const [a, b, c, d, e, f] = toCanvas;
	if (b === 0 && c === 0 && a > 0 && d > 0) {
		const left = -e / a;
		const top = -f / d;
		const bounds: EmfBounds = { left, top, right: left + canvasW / a, bottom: top + canvasH / d };
		return replayEmfRecords(view, ctx, bounds, canvasW, canvasH, 1, options);
	}
	const bounds: EmfBounds = { left: 0, top: 0, right: canvasW, bottom: canvasH };
	return replayEmfRecords(view, ctx, bounds, canvasW, canvasH, 1, {
		...options,
		plusBaseTransform: toCanvas,
		gdiDrawing: false,
	});
}

registerNestedMetafileReplayer(replayNestedEmf);
