/**
 * Async pre-decode pass for EMF+ TextureFill brushes whose embedded image is
 * a compressed (PNG/JPEG) bitmap.
 *
 * The main record-replay pipeline (`emf-record-replay.ts` / `emf-plus-replay.ts`)
 * is entirely synchronous, because Canvas 2D drawing calls are synchronous and
 * a brush must be fully resolved before the shape it paints is filled. A
 * compressed embedded image needs an async image decode
 * (`createImageBitmap`/`@napi-rs/canvas`'s `loadImage`), which
 * `parseEmfPlusBrushObject`'s synchronous, per-record parse cannot perform;
 * `DrawImage`/`DrawImagePoints` sidestep the same problem by deferring the
 * actual image draw until after replay completes (`processDeferredImages`),
 * but a brush's fill happens inline with vector drawing and cannot be
 * deferred the same way.
 *
 * This module runs BEFORE replay starts: it walks the raw metafile once,
 * looking only for `EMFPLUS_OBJECT` records whose type is Brush and whose
 * data is a TextureFill brush with a compressed embedded image (an
 * uncompressed pixel bitmap is already handled synchronously and is left
 * alone), decodes each one asynchronously, and returns a cache keyed by the
 * brush object's `cacheKey`: the `dataOff` (in the ORIGINAL buffer) of its
 * `EMFPLUS_OBJECT` record, or of the first record of a continuation run.
 * The real replay pass threads this cache through
 * `EmfPlusReplayCtx.textureCache`; when the synchronous brush parser hits
 * the same compressed brush again (with the same key, since both passes
 * walk the identical buffer), it uses the cached pixels instead of falling
 * back to a flat colour.
 *
 * A brush large enough to be split across `EMFPLUS_OBJECT` continuation
 * records (routinely spread over several `EMR_COMMENT` records) is
 * reassembled here by {@link feedEmfPlusObjectRecord}, the very function
 * the replay uses, with one accumulator carried across the whole file, so
 * the assembled bytes and the cache key agree between the two passes.
 *
 * @module emf-plus-texture-predecode
 */

import type { Budget } from './abort-budget';
import {
	createTempCanvas,
	canvasDrawImage,
	canvasGetImageData,
	decodeDeferredImageBytes,
} from './emf-canvas-helpers';
import {
	EMFPLUS_BRUSHTYPE_TEXTUREFILL,
	EMFPLUS_DRAWARC,
	EMFPLUS_DRAWBEZIERS,
	EMFPLUS_DRAWCLOSEDCURVE,
	EMFPLUS_DRAWCURVE,
	EMFPLUS_DRAWDRIVERSTRING,
	EMFPLUS_DRAWELLIPSE,
	EMFPLUS_DRAWIMAGE,
	EMFPLUS_DRAWIMAGEPOINTS,
	EMFPLUS_DRAWLINES,
	EMFPLUS_DRAWPATH,
	EMFPLUS_DRAWPIE,
	EMFPLUS_DRAWRECTS,
	EMFPLUS_DRAWSTRING,
	EMFPLUS_FILLCLOSEDCURVE,
	EMFPLUS_FILLELLIPSE,
	EMFPLUS_FILLPATH,
	EMFPLUS_FILLPIE,
	EMFPLUS_FILLPOLYGON,
	EMFPLUS_FILLRECTS,
	EMFPLUS_FILLREGION,
	EMFPLUS_OBJECT,
	EMFPLUS_OBJECTTYPE_BRUSH,
	EMFPLUS_OBJECTTYPE_PEN,
	EMFPLUS_SIGNATURE,
	EMFPLUS_STROKEFILLPATH,
	EMR_COMMENT,
	EMR_EOF,
} from './emf-constants';
import {
	createContinuationAccumulator,
	feedEmfPlusObjectRecord,
	type AssembledEmfPlusObject,
	type ContinuationAccumulator,
} from './emf-plus-continuation';
import {
	findCompressedTextureImageBytes,
	looksLikeGraphicsVersion,
	textureBrushImageOffset,
} from './emf-plus-brush-parser';
import { encodedImageSize } from './emf-image-payload';
import { emfLog, emfWarn } from './emf-logging';
import { penBrushOffset } from './emf-plus-object-complex';
import type { EmfPlusDecodedTexture, EmfPlusTextureCache } from './emf-types';

export const EMF_PLUS_SCAN_RECORD_LIMIT = 500000;

export interface EmfRecordObserver {
	emf(type: number, dataOff: number, recordSize: number): void;
	plus(type: number, dataOff: number, dataSize: number): void;
}

/** What the images decoded ahead of replay may use together; one object serves a whole conversion. */
export interface PredecodeLimits {
	budget?: Budget | null;
	/** Pixels that may still be decoded and kept. */
	pixelsLeft: number;
}

/**
 * Pixels decoded ahead of replay and held through it (1 GB as RGBA). Past
 * it an Image object keeps the deferred path, which decodes one at a time
 * (SVG output embeds its original bytes either way), and a texture brush
 * paints its flat fallback colour.
 */
const MAX_PREDECODED_PIXELS = 256 * 1024 * 1024;

/** Largest width or height decoded ahead of replay. */
const MAX_IMAGE_SIDE = 8192;

/** Fresh {@link PredecodeLimits} for one conversion. */
export function predecodeLimits(budget?: Budget | null): PredecodeLimits {
	return { budget, pixelsLeft: MAX_PREDECODED_PIXELS };
}

/** One candidate compressed-texture image found during the scan. */
interface Candidate {
	/** The brush object's cache key (see {@link AssembledEmfPlusObject.cacheKey}). */
	key: number;
	/** The bytes holding the image: the original view, or an assembled continuation buffer. */
	view: DataView;
	byteStart: number;
	byteEnd: number;
	/** Some record paints with it. */
	drawn: boolean;
}

/**
 * Collects the compressed TextureFill image byte range of one complete EMF+
 * object, if it is such a brush, or a pen whose own brush is one (keyed by
 * the pen object, which parses its brush with the same key).
 */
function collectTextureCandidate(obj: AssembledEmfPlusObject, out: Candidate[]): void {
	const objectType = (obj.flags >> 8) & 0x7f;
	if ((objectType !== EMFPLUS_OBJECTTYPE_BRUSH && objectType !== EMFPLUS_OBJECTTYPE_PEN) || obj.dataSize < 8) {
		return;
	}
	const { view } = obj;
	const recEnd = obj.dataOff + obj.dataSize;
	let dataOff = obj.dataOff;
	if (objectType === EMFPLUS_OBJECTTYPE_PEN) {
		const brushOff = penBrushOffset(view, obj.dataOff, obj.dataSize);
		if (brushOff === null) {
			return;
		}
		dataOff = brushOff;
	}
	const hasVersion = looksLikeGraphicsVersion(view.getUint32(dataOff, true));
	const typeOff = dataOff + (hasVersion ? 4 : 0);
	if (typeOff + 8 > recEnd || view.getUint32(typeOff, true) !== EMFPLUS_BRUSHTYPE_TEXTUREFILL) {
		return;
	}
	const imgOff = textureBrushImageOffset(view, typeOff + 4, recEnd);
	if (imgOff === null) {
		return;
	}
	const bytes = findCompressedTextureImageBytes(view, imgOff, recEnd);
	if (bytes) {
		out.push({ key: obj.cacheKey, view, byteStart: bytes.start, byteEnd: bytes.end, drawn: false });
	}
}

/** Calls `drawn` with the object ids of the image, brush or pen the record draws with. */
function reportDrawn(view: DataView, recType: number, recFlags: number, dataOff: number, drawn: (objectId: number) => void): void {
	const word = (i: number) => (dataOff + 4 * i + 4 <= view.byteLength ? view.getUint32(dataOff + 4 * i, true) & 0xff : -1);
	switch (recType) {
		case EMFPLUS_DRAWIMAGE:
		case EMFPLUS_DRAWIMAGEPOINTS:
		case EMFPLUS_DRAWRECTS:
		case EMFPLUS_DRAWLINES:
		case EMFPLUS_DRAWELLIPSE:
		case EMFPLUS_DRAWPIE:
		case EMFPLUS_DRAWARC:
		case EMFPLUS_DRAWCLOSEDCURVE:
		case EMFPLUS_DRAWCURVE:
		case EMFPLUS_DRAWBEZIERS:
			drawn(recFlags & 0xff);
			return;
		case EMFPLUS_FILLRECTS:
		case EMFPLUS_FILLPOLYGON:
		case EMFPLUS_FILLELLIPSE:
		case EMFPLUS_FILLPIE:
		case EMFPLUS_FILLREGION:
		case EMFPLUS_FILLPATH:
		case EMFPLUS_FILLCLOSEDCURVE:
		case EMFPLUS_DRAWSTRING:
		case EMFPLUS_DRAWDRIVERSTRING:
			// Flag 0x8000: the record holds a colour, not a brush.
			if ((recFlags & 0x8000) === 0) {
				drawn(word(0));
			}
			return;
		case EMFPLUS_DRAWPATH:
			drawn(word(0));
			return;
		case EMFPLUS_STROKEFILLPATH:
			drawn(word(0));
			drawn(word(1));
			return;
		default:
			return;
	}
}

/**
 * Scans one EMF+ record sub-stream (the payload of a single EMR_COMMENT),
 * calling `visit` with every complete object record. Mirrors just enough of `replayEmfPlusRecords`' record-walking loop to find
 * OBJECT records (reassembling continuation runs through `acc`, which
 * persists across sub-streams); it does not track drawing state, since
 * object records are self-contained.
 */
function scanEmfPlusStream(
	view: DataView,
	offset: number,
	length: number,
	acc: ContinuationAccumulator,
	visit: (obj: AssembledEmfPlusObject) => void,
	observer: EmfRecordObserver | undefined,
	drawn: ((objectId: number) => void) | undefined,
): void {
	const end = offset + length;
	let off = offset;
	let recordCount = 0;
	while (off + 12 <= end && recordCount < EMF_PLUS_SCAN_RECORD_LIMIT) {
		const recType = view.getUint16(off, true);
		const recFlags = view.getUint16(off + 2, true);
		const recSize = view.getUint32(off + 4, true);
		const recDataSize = view.getUint32(off + 8, true);
		if (recSize < 12 || off + recSize > end) {
			break;
		}
		recordCount++;
		if (observer && recDataSize <= recSize - 12) observer.plus(recType, off + 12, recDataSize);
		if (drawn) {
			reportDrawn(view, recType, recFlags, off + 12, drawn);
		}
		if (recType === EMFPLUS_OBJECT) {
			const assembled = feedEmfPlusObjectRecord(acc, view, recFlags, off + 12, recDataSize);
			if (assembled) {
				visit(assembled);
			}
		}
		off += recSize;
	}
	if (recordCount >= EMF_PLUS_SCAN_RECORD_LIMIT) {
		reportAll(drawn);
	}
}

/** The scan stopped early: any object alive now may still be drawn. */
function reportAll(drawn: ((objectId: number) => void) | undefined): void {
	for (let id = 0; drawn && id < 256; id++) {
		drawn(id);
	}
}

/**
 * Calls `visit` with every complete EMF+ object (continuation runs
 * reassembled exactly as the replay reassembles them, so its cache key
 * matches) found in the raw EMF byte stream's `EMR_COMMENT`/EMF+
 * sub-streams, and `drawn` with the object id of every image, brush and pen a
 * record draws with, in record order. A no-op for WMF input, which has no EMF+ records.
 */
export function walkEmfPlusObjects(
	view: DataView,
	visit: (obj: AssembledEmfPlusObject) => void,
	observer?: EmfRecordObserver,
	drawn?: (objectId: number) => void,
): void {
	const acc = createContinuationAccumulator();
	let offset = 0;
	const maxOffset = view.byteLength;
	let recordCount = 0;
	while (offset + 8 <= maxOffset && recordCount < EMF_PLUS_SCAN_RECORD_LIMIT) {
		const recType = view.getUint32(offset, true);
		const recSize = view.getUint32(offset + 4, true);
		if (recSize < 8 || offset + recSize > maxOffset) {
			break;
		}
		recordCount++;
		observer?.emf(recType, offset + 8, recSize);
		if (recType === EMR_COMMENT && recSize >= 16) {
			const dataOff = offset + 8;
			const commentDataSize = view.getUint32(dataOff, true);
			const sig = view.getUint32(dataOff + 4, true);
			if (sig === EMFPLUS_SIGNATURE && commentDataSize > 4) {
				scanEmfPlusStream(view, dataOff + 8, commentDataSize - 4, acc, visit, observer, drawn);
			}
		} else if (recType === EMR_EOF) {
			break;
		}
		offset += recSize;
	}
	if (recordCount >= EMF_PLUS_SCAN_RECORD_LIMIT) {
		reportAll(drawn);
	}
}

/** Collects every compressed TextureFill image byte range in the file, and whether something is painted with it. */
function scanEmfForTextureCandidates(view: DataView): Candidate[] {
	const candidates: Candidate[] = [];
	const byId = new Map<number, Candidate>();
	const visit = (obj: AssembledEmfPlusObject) => {
		// An object takes the place of the one that had its id.
		byId.delete(obj.flags & 0xff);
		const before = candidates.length;
		collectTextureCandidate(obj, candidates);
		if (candidates.length > before) {
			byId.set(obj.flags & 0xff, candidates[before]);
		}
	};
	walkEmfPlusObjects(view, visit, undefined, (id) => {
		const candidate = byId.get(id);
		if (candidate) {
			candidate.drawn = true;
		}
	});
	return candidates;
}

/**
 * Decodes compressed image bytes (a PNG/JPEG/etc. blob) into top-down RGBA
 * pixels, taken off `limits`; `null` when it cannot be decoded or is larger
 * than what is left (`tooLarge` is called for the latter).
 */
export async function decodeCompressedBytesToRgba(
	view: DataView,
	start: number,
	end: number,
	limits: PredecodeLimits = predecodeLimits(),
	tooLarge?: (width: number, height: number) => void,
): Promise<EmfPlusDecodedTexture | null> {
	limits.budget?.check();
	const byteLength = end - start;
	if (byteLength <= 0) {
		return null;
	}
	// Copy into a plain ArrayBuffer: `view.buffer` may be a SharedArrayBuffer,
	// which the Blob constructor `decodeDeferredImageBytes` uses does not
	// accept under strict TypeScript typing (see the same copy in
	// `emf-converter.ts`'s `processDeferredImages`).
	const src = new Uint8Array(view.buffer, view.byteOffset + start, byteLength);
	// The header tells the size before anything is allocated for the pixels.
	const claimed = encodedImageSize(src);
	if (claimed && (Math.max(claimed.w, claimed.h) > MAX_IMAGE_SIDE || claimed.w * claimed.h > limits.pixelsLeft)) {
		tooLarge?.(claimed.w, claimed.h);
		return null;
	}
	const bytes = new ArrayBuffer(byteLength);
	new Uint8Array(bytes).set(src);
	try {
		const decoded = await decodeDeferredImageBytes(bytes);
		if (!decoded) {
			return null;
		}
		const { width, height } = decoded;
		if (width <= 0 || height <= 0 || width > MAX_IMAGE_SIDE || height > MAX_IMAGE_SIDE || width * height > limits.pixelsLeft) {
			decoded.close();
			return null;
		}
		limits.pixelsLeft -= width * height;
		if ('data' in decoded.drawable && decoded.drawable.data instanceof Uint8ClampedArray) {
			// Bundled decoders already return straight RGBA pixels: read them directly
			// instead of round-tripping through a temp canvas, which would fail if
			// `@napi-rs/canvas` finished loading concurrently mid-decode.
			const rgba = new Uint8ClampedArray(decoded.drawable.data);
			decoded.close();
			return { width, height, rgba };
		}
		const temp = createTempCanvas(width, height);
		if (!temp) {
			decoded.close();
			return null;
		}
		canvasDrawImage(temp.ctx, decoded.drawable, 0, 0, width, height);
		decoded.close();
		const pixels = canvasGetImageData(temp.ctx, 0, 0, width, height);
		return { width, height, rgba: new Uint8ClampedArray(pixels.data.buffer.slice(0)) };
	} catch (err) {
		emfWarn(
			'preDecodeEmfPlusTextures: failed to decode a compressed texture image:',
			err instanceof Error ? err.message : err,
		);
		return null;
	}
}

/**
 * Pre-decodes every compressed EMF+ TextureFill brush image found in `view`,
 * and painted with by some record, returning a cache the real replay pass consults via
 * `EmfPlusReplayCtx.textureCache`. Returns an empty map for WMF input, or an
 * EMF file with no such brushes (the overwhelming common case), so callers
 * can always `await` this unconditionally without a format check.
 */
export async function preDecodeEmfPlusTextures(view: DataView, limits: PredecodeLimits = predecodeLimits()): Promise<EmfPlusTextureCache> {
	const cache: EmfPlusTextureCache = new Map();
	let candidates: Candidate[];
	try {
		candidates = scanEmfForTextureCandidates(view);
	} catch (err) {
		emfWarn('preDecodeEmfPlusTextures: scan failed:', err instanceof Error ? err.message : err);
		return cache;
	}
	if (candidates.length === 0) {
		return cache;
	}
	emfLog(`preDecodeEmfPlusTextures: found ${candidates.length} compressed-texture candidate(s)`);
	for (const c of candidates) {
		if (!c.drawn) {
			continue;
		}
		const decoded = await decodeCompressedBytesToRgba(c.view, c.byteStart, c.byteEnd, limits, (width, height) =>
			console.warn(`[emf-converter] A ${width}x${height} texture is too large to decode; its brush paints a flat color.`),
		);
		if (decoded) {
			cache.set(c.key, decoded);
			emfLog(`preDecodeEmfPlusTextures: decoded texture for key=0x${c.key.toString(16)}: ${decoded.width}x${decoded.height}`);
		}
	}
	return cache;
}
