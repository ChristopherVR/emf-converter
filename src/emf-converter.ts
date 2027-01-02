/**
 * Public API: auto-detecting EMF/WMF conversion to PNG or SVG.
 *
 * The conversion pipeline for both formats and both outputs follows the same
 * high-level steps:
 * 1. Parse the file header to determine logical bounds and output dimensions
 *    (tried as EMF first, then WMF, to auto-detect the format).
 * 2. Create a drawing surface: an in-memory canvas (OffscreenCanvas
 *    preferred, HTMLCanvasElement fallback, or the optional `@napi-rs/canvas`
 *    Node.js backend) for PNG output, or an {@link SvgContext} recorder for
 *    SVG output.
 * 3. Replay every metafile record onto the surface in order.
 * 4. Resolve "deferred images", bitmap / embedded-metafile draws that require
 *    async image decoding (via {@link createImageBitmap} or, in Node.js, the
 *    `@napi-rs/canvas` `loadImage` helper). SVG output embeds PNG/JPEG/GIF/
 *    WebP bytes verbatim and nested metafiles as nested SVG, with no decode.
 * 5. Export: a `data:image/png;base64,...` URL, or an SVG tree that can be
 *    serialised to markup, a data URL, React elements, or JSX source.
 *
 * @module emf-converter
 */

import { effectedDraw } from './emf-plus-draw-image';
import {
	canvasDrawImage,
	canvasGetImageData,
	canvasPutImageData,
	computeSurfaceSize,
	createCanvas,
	createImageDataCompat,
	createTempCanvas,
	decodeDeferredImageBytes,
	decodeImageBytesBuiltIn,
	ensureNodeCanvasModule,
	isNodeCanvasBackendReady,
	usingSoftwareCanvas,
	DEFAULT_DPI_SCALE,
	type Drawable,
} from './emf-canvas-helpers';
import { decodeDibToImageData } from './emf-dib-decoder';
import type { GdiFontCollection } from './gdi-font-engine';
import { decodeBmpFile, payloadSize, sniffImageMime } from './emf-image-payload';
import { getEmfFrameBounds, parseEmfHeader, getRenderableEmfBounds, parseWmfHeader } from './emf-header-parser';
import { meterCanvas } from './canvas-meter';
import { hasClipRecords, hasWmfClipRecords, watchDrawing } from './drawing-poll';
import { DEBUG_EMF, emfLog, emfWarn } from './emf-logging';
import { dropIdleClips } from './idle-clips';
import { resampleImage } from './emf-plus-image-resample';
import { preDecodeEmfPlusImages } from './emf-plus-image-predecode';
import { predecodeLimits, preDecodeEmfPlusTextures } from './emf-plus-texture-predecode';
import { replayEmfRecordsSteps } from './emf-record-replay';
import { prepareWmfReplayData } from './replay-data-preflight';
import { isSvgContext } from './svg-capabilities';
import { BUDGET, Budget, budgetFor, runSliced, runSync, untimed } from './abort-budget';
import type { AnyCanvas, CanvasContext, DeferredImageDraw, DeferredImageResample } from './emf-types';
import { SoftwareRasterCanvas } from './software-raster';
import type { ImagePayload, SvgContext } from './svg-context';
import { bytesToBase64, svgMarkupToDataUrl, svgTreeToDataUrl, svgTreeToString } from './svg-tree';
import type { SvgNode } from './svg-tree';
import { readMetafileInput, type MetafileInput } from './metafile-input';
import { extractEmbeddedEmf } from './wmf-embedded-emf';
import { wmfPlayback } from './wmf-mapping';
import { replayWmfRecordsSteps } from './wmf-replay';

/**
 * Configuration options for EMF/WMF conversion.
 */
export interface EmfConvertOptions {
	/** WMF playback-device pixels per inch; defaults to 96 on each axis. */
	wmfReferenceDpi?: number | { x: number; y: number };
	/**
	 * ANSI code page of the playback device (Windows `GetACP()`), used for
	 * ANSI/DEFAULT charset text in EMF and WMF ANSI text records and for WMF
	 * LOGFONT face names, as Windows decodes them. Defaults to 1252.
	 * Supported values: 874, 932, 936, 949, 950, 1250..1258, 54936 and
	 * 65001. Other values fall back to 1252. Explicit text charsets keep
	 * their own code page.
	 */
	ansiCodePage?: number;
	/**
	 * OEM code page of the playback device (Windows `GetOEMCP()`), used for
	 * OEM_CHARSET text in EMF and WMF ANSI text records. Defaults to 437.
	 * Supported values: 437, 737, 775, 850, 852, 855, 858, 860, 861, 862,
	 * 863, 865, 866, 874, 932, 936, 949 and 950. Other values fall back to 437.
	 */
	oemCodePage?: number;
	/**
	 * ANSI code page of the WMF playback device only; overrides
	 * {@link ansiCodePage} for WMF input. Same values as `ansiCodePage`.
	 */
	wmfAnsiCodePage?: number;
	/** Maximum output width in pixels. */
	maxWidth?: number;
	/** Maximum output height in pixels. */
	maxHeight?: number;
	/**
	 * DPI scale factor for higher-resolution output.
	 * Default is 1 (1:1 pixel mapping). Values above 4 are clamped to 4 to
	 * prevent excessive memory usage.
	 */
	dpiScale?: number;
	/**
	 * Which EMF header rectangle the output covers.
	 *
	 * `'bounds'` (the default) is `rclBounds`, the extent of the ink: the
	 * output is cropped to the drawing.
	 *
	 * `'frame'` is `rclFrame`, the picture's declared frame, margins
	 * included. Windows and Office map this rectangle onto the box a picture
	 * is placed in, so use it when the output goes into a box of the
	 * picture's declared size. Ink outside the frame is cut off. A file whose
	 * frame or device size is unusable falls back to `'bounds'`.
	 *
	 * WMF output is the same either way: a placeable WMF always covers its
	 * header's bounding box, and other WMFs declare no frame. A WMF that
	 * carries its original EMF follows that EMF's header.
	 */
	viewport?: 'bounds' | 'frame';
	/**
	 * Hard cap on the output canvas width/height in pixels. Guards against
	 * pathological metafiles. Defaults to {@link MAX_CANVAS_DIMENSION} (8192).
	 */
	maxCanvasDimension?: number;
	/**
	 * Maximum number of records processed per stream before replay stops.
	 * Defaults to 200,000 for GDI/WMF and 500,000 for the finer-grained EMF+
	 * stream. Supplying a value overrides both with the same cap.
	 */
	maxRecords?: number;
	/**
	 * Optional map from a (case-insensitive) Windows face name to a CSS font
	 * family available in the rendering environment, e.g. `{ calibri: 'Carlito',
	 * 'ms shell dlg': 'Tahoma' }`. Applied to GDI, WMF, and EMF+ text.
	 */
	fontFamilyMap?: Record<string, string>;
	/**
	 * Smooth shape edges instead of reproducing Windows' own rasterisation.
	 *
	 * PNG output defaults to `false`: plain-GDI vector shapes (Rectangle,
	 * Ellipse, RoundRect, Polygon, Polyline, arcs, bracketed paths, wide
	 * pens) are rasterised the way Windows GDI does, with its 28.4
	 * fixed-point geometry, fill rule, line algorithm and Bezier flattening,
	 * and EMF+ fills, strokes and clips follow the GDI+ `SmoothingMode` the
	 * file records (None, Default and HighSpeed aliased on GDI+'s pixel grid,
	 * AntiAlias and HighQuality with GDI+'s 8 x 4-sample antialiasing), so the
	 * PNG matches what Windows paints pixel for pixel.
	 *
	 * `true` draws every edge with Canvas's own antialiasing instead (still
	 * with GDI's geometry, pen widths, caps, joins and dash patterns), which
	 * looks smoother than Windows, especially for files recorded without
	 * GDI+ antialiasing.
	 *
	 * SVG output defaults to smooth vector edges (an SVG is meant to scale);
	 * `false` there embeds Windows' aliased shape pixels as image patches.
	 */
	gdiAntialias?: boolean;
	/**
	 * Font files to render GDI and WMF text with, exactly as Windows GDI
	 * does: TrueType `.ttf` / `.ttc` and raster `.fon` / `.fnt` bytes
	 * (`loadSystemFonts()` reads the installed ones in Node.js). The
	 * LOGFONT is realised against these files (face, weight, slant,
	 * `lfHeight`/`lfWidth`, charset fallback), each TrueType glyph is grid-fitted by the font's own TrueType
	 * instructions and scan-converted with TrueType dropout control
	 * (non-antialiased, 4x4 grayscale or ClearType per the LOGFONT's
	 * `lfQuality`), and glyphs are placed on GDI's integer device grid with
	 * GDI's own advance widths, cell metrics, underline and strike-out.
	 * Raster faces (MS Sans Serif, Helv, System, Terminal, ...) are drawn
	 * from their bitmaps at the size and whole-number stretch GDI picks.
	 * Supply the fonts the metafile names (for Windows-authored files, the
	 * matching files from `C:\Windows\Fonts`); a face that is missing is
	 * substituted the way GDI's font mapper would (by pitch and family),
	 * and without this option text is drawn with the canvas font engine.
	 * Ignored by SVG output, which keeps text as `<text>` but takes its
	 * per-glyph positions and metrics from these fonts.
	 */
	fonts?: Array<ArrayBuffer | ArrayBufferView>;
	/**
	 * Windows' system-wide font smoothing, which GDI applies to fonts that
	 * ask for `DEFAULT_QUALITY`, `DRAFT_QUALITY` or `PROOF_QUALITY` (most
	 * metafiles): `'cleartype'` (Windows' default), `'gray'` (standard
	 * antialiasing) or `'mono'` (smoothing off). GDI+ text with the
	 * SystemDefault rendering hint (EMF+ files without a TextRenderingHint)
	 * follows it too: ClearTypeGridFit, AntiAliasGridFit or single-bit
	 * grid-fitted. Only used with `fonts`.
	 */
	fontSmoothing?: 'cleartype' | 'gray' | 'mono';
	/**
	 * Cancels the conversion. When the signal aborts, the conversion stops and
	 * the returned promise rejects with `signal.reason` (as `fetch` does),
	 * which is different from the `null` that means "not a valid metafile".
	 * Replay checks the signal at every record and inside the long loops of
	 * one record and, while a signal is supplied, yields to the event loop
	 * between records about every 16 ms so that `AbortSignal.timeout()` timers
	 * and `abort()` calls from other tasks can fire mid-conversion. A single
	 * call into the canvas or an image decoder cannot be interrupted before it
	 * finishes. An already-aborted signal rejects immediately.
	 */
	signal?: AbortSignal;
	/**
	 * Wall-clock budget in milliseconds, counted from the call. The time a
	 * first conversion spends loading the canvas backend and the converter's
	 * own modules does not count towards it. When it runs
	 * out the promise rejects with a `DOMException` named `TimeoutError`, as
	 * `AbortSignal.timeout()` does. Checked at every record and inside the long
	 * loops of one record, so most files stop soon after it. The overrun is at
	 * most one call that cannot be interrupted: a canvas operation (which may
	 * draw everything recorded before it), an image decoder or the encoder. For
	 * a hostile file that can be several seconds; run untrusted files in a
	 * worker or process that can be stopped. Needs no event-loop turn: it works
	 * without a `signal`.
	 */
	timeoutMs?: number;
}

/** Options as passed between internal entry points, carrying the shared budget. */
type InternalOptions = EmfConvertOptions & { [BUDGET]?: Budget };

/** The options with this call's budget attached, so nested conversions share it. */
function withBudget<T extends object | undefined>(options: T, budget: Budget | null): T {
	return (budget ? { ...options, [BUDGET]: budget } : options) as T;
}

/**
 * Options for {@link convertMetafileToJpegDataUrl}: every
 * {@link EmfConvertOptions} field plus the JPEG encoding settings.
 */
export interface JpegConvertOptions extends EmfConvertOptions {
	/**
	 * JPEG quality from 0 to 1, as for `canvas.toDataURL('image/jpeg', quality)`.
	 * Default 0.92.
	 */
	quality?: number;
	/**
	 * Colour the transparent background and translucent pixels are
	 * composited over, as `#rgb` or `#rrggbb` (JPEG has no alpha channel).
	 * Default `'#ffffff'`.
	 */
	background?: string;
	/**
	 * `true` averages colour over 2 x 2 pixels (4:2:0) for a smaller file.
	 * Default `false`: full-resolution colour (4:4:4), which keeps coloured
	 * lines and text free of colour fringes.
	 */
	chromaSubsampling?: boolean;
}

/**
 * Options for {@link convertMetafileToWebpDataUrl}: every
 * {@link EmfConvertOptions} field plus the WebP encoding settings.
 */
export interface WebpConvertOptions extends EmfConvertOptions {
	/**
	 * `true` (the default) writes lossless WebP: exact pixels, transparency
	 * kept. `false` writes lossy WebP at {@link WebpConvertOptions.quality}.
	 */
	lossless?: boolean;
	/**
	 * Lossy quality from 0 to 1. Default 0.8. Ignored when `lossless` is true.
	 */
	quality?: number;
}

/**
 * Options for the SVG outputs ({@link convertMetafileToSvg} and friends).
 * `maxWidth`/`maxHeight`/`dpiScale`/`maxCanvasDimension` set the SVG's
 * coordinate space (its `viewBox` and default `width`/`height`) and the
 * resolution of any embedded raster content; vector content stays sharp at
 * any display size.
 */
export interface SvgConvertOptions extends EmfConvertOptions {
	/**
	 * Keep vector strokes made with a zero-width GDI pen one CSS pixel
	 * wide when the SVG is resized, using `vector-effect="non-scaling-stroke"`.
	 * Other pens keep their logical widths. Default `false` for SVG consumers
	 * that expect all strokes to scale with the drawing.
	 */
	nonScalingHairlines?: boolean;
	/**
	 * Write a text whose letters have places of their own as one `<text>` with lists of places in `x` and
	 * `y`, which is much smaller than an element for each letter. Letters that change with their neighbours,
	 * such as Arabic ones, stay apart. Default `false`: a reader that takes only the first number of such a
	 * list would lose the places of the other letters. Browsers read them.
	 */
	textPositionLists?: boolean;
	/**
	 * Evaluate raster operations that read the destination (exact ROP3 blits,
	 * bitwise ROP2, pattern-brush fills combined through ROP2, and
	 * `gdiAntialias: false` shapes) against a hidden raster mirror of the
	 * drawing, and embed the pixels they change as image patches. The mirror
	 * is the canvas backend when one exists (browser/worker canvas, or
	 * `@napi-rs/canvas` in Node.js) and the built-in pure-JavaScript
	 * rasteriser otherwise, so this needs no canvas. The built-in mirror
	 * cannot draw glyphs: where a raster operation reads pixels under text,
	 * every pixel whose result does not depend on the glyphs stays exact and
	 * the rest is handed to the SVG renderer as a blend-mode layer (exact for
	 * inversion and for masks whose channels are all 0 or 255). With `false`,
	 * no mirror is kept (and `@napi-rs/canvas` is not loaded in Node.js) and
	 * those operations fall back to SVG blend modes (`mix-blend-mode`), which
	 * are exact for the common mask ROPs on black/white masks and approximate
	 * otherwise. Default `true`.
	 */
	exactRasterOps?: boolean;
	/**
	 * How EMF+ `DrawImage` bitmaps are scaled. `'renderer'` (the default)
	 * embeds the original image and lets the SVG renderer scale it with its
	 * own smoothing, which stays sharp at any display size. `'exact'` bakes
	 * each draw at device resolution with the GDI+-matching resampler (the
	 * PNG output's `InterpolationMode`/`PixelOffsetMode` model), so the SVG
	 * shows what GDI+ painted pixel for pixel at its nominal size. PNG and
	 * BMP images are decoded in pure JavaScript; JPEG, GIF and other formats
	 * use the available image decoder and otherwise keep `'renderer'`
	 * scaling. The resampler covers nearest-neighbour, bilinear, bicubic
	 * and high-quality modes; its remaining native differences also apply
	 * to the baked SVG pixels.
	 */
	imageResampling?: 'renderer' | 'exact';
	/**
	 * Emit `width`/`height` attributes on the root `<svg>` (the `viewBox` is
	 * always emitted). Set `false` for a fluid SVG that fills its container.
	 * Default `true`.
	 */
	includeSize?: boolean;
	/**
	 * Prefix for every generated element id (clip paths, gradients,
	 * patterns). Ids must be unique within an HTML document, so give each
	 * inlined SVG its own prefix. Defaults to a per-process counter
	 * (`emf1-`, `emf2-`, ...).
	 */
	idPrefix?: string;
}

const MAX_METAFILE_RECURSION = 3;

// ---------------------------------------------------------------------------
// Shared replay
// ---------------------------------------------------------------------------

/** A drawing surface the replay can target. */
interface Surface {
	ctx: CanvasContext;
	width: number;
	height: number;
}

/** Creates the output surface once the logical size is known. */
type SurfaceFactory = (logicalW: number, logicalH: number) => Surface | null;

/**
 * Detects the format, replays every record onto the surface the factory
 * creates, and returns that surface plus the deferred image draws. `null`
 * when the buffer is neither a valid EMF nor WMF, its bounds are empty, the
 * surface could not be created, or replay threw.
 */
async function replayMetafile(
	buffer: ArrayBuffer,
	options: EmfConvertOptions | undefined,
	createSurface: SurfaceFactory,
	prepareBackend?: () => Promise<unknown>,
): Promise<{ surface: Surface; deferredImages: DeferredImageDraw[] } | null> {
	emfLog(`replayMetafile: input buffer ${buffer.byteLength} bytes`);
	if (DEBUG_EMF && buffer.byteLength >= 16) {
		const hdrBytes = new Uint8Array(buffer, 0, 16);
		emfLog(
			`replayMetafile: first 16 bytes: [${Array.from(hdrBytes)
				.map((b) => b.toString(16).padStart(2, '0'))
				.join(' ')}]`,
		);
	}
	const opts = options ?? {};
	const budget = budgetFor(opts as InternalOptions);
	const dpiScale = opts.dpiScale ?? DEFAULT_DPI_SCALE;
	let view = new DataView(buffer);

	// Detection tries EMF first: parseEmfHeader is a cheap, side-effect-free
	// probe that returns null unless the buffer starts with EMR_HEADER.
	let emfHeader: ReturnType<typeof parseEmfHeader> = null;
	try {
		emfHeader = parseEmfHeader(view);
	} catch (err) {
		emfWarn('replayMetafile: parseEmfHeader threw during detection:', err instanceof Error ? err.message : err);
	}
	if (!emfHeader) {
		// A WMF written by GetWinMetaFileBits carries the original EMF in
		// META_ESCAPE comments; Windows plays that EMF instead of the WMF
		// records when it is intact (wmf-embedded-emf.ts), and so do we.
		try {
			const wmfHeader = parseWmfHeader(view);
			const embedded = wmfHeader ? extractEmbeddedEmf(view, wmfHeader.headerSize) : null;
			if (embedded) {
				const embeddedView = new DataView(embedded);
				emfHeader = parseEmfHeader(embeddedView);
				if (emfHeader) {
					emfLog('replayMetafile: WMF carries an embedded EMF; playing the EMF');
					view = embeddedView;
				}
			}
		} catch (err) {
			emfWarn('replayMetafile: embedded-EMF probe threw:', err instanceof Error ? err.message : err);
		}
	}

	if (emfHeader) {
		emfLog('replayMetafile: detected EMF (valid EMR_HEADER)');
		try {
			const renderBounds =
				(opts.viewport === 'frame' ? getEmfFrameBounds(view) : null) ?? getRenderableEmfBounds(emfHeader);
			if (!renderBounds) {
				emfLog('replayMetafile: getRenderableEmfBounds returned null');
				return null;
			}
			if (prepareBackend) await untimed(budget, prepareBackend);
			budget?.check();
			// Decode any compressed EMF+ TextureFill brush images up front: the
			// replay pass is synchronous end-to-end and cannot perform the async
			// image decode a compressed brush needs mid-fill (unlike DrawImage,
			// whose actual draw is deferred). A no-op for files without them.
			const limits = predecodeLimits(budget);
			const textureCache = await preDecodeEmfPlusTextures(view, limits);
			// Likewise every EMF+ Image object, so DrawImage paints in record order
			// under the clip active at that record (emf-plus-draw-image.ts).
			const imageCache = await preDecodeEmfPlusImages(view, 0, { maxRecords: opts.maxRecords, budget }, limits);
			budget?.check();
			const surface = createSurface(
				renderBounds.right - renderBounds.left,
				renderBounds.bottom - renderBounds.top,
			);
			if (!surface) {
				emfLog('replayMetafile: surface creation failed');
				return null;
			}
			prepareDrawing(surface.ctx, budget, hasClipRecords(view));
			surface.ctx.save();
			const deferredImages = await runSliced(budget, replayEmfRecordsSteps(
				view,
				surface.ctx,
				renderBounds,
				surface.width,
				surface.height,
				dpiScale,
				{
					maxRecords: opts.maxRecords,
					maxRecordsEmfPlus: opts.maxRecords,
					fontFamilyMap: opts.fontFamilyMap,
					codePages: { ansi: opts.ansiCodePage, oem: opts.oemCodePage },
					textureCache,
					imageCache,
					gdiAntialias: opts.gdiAntialias,
					fonts: await fontCollection(opts, budget),
				},
			), () => encodePending(surface.ctx, budget));
			// Clears any clipping regions record handlers installed.
			surface.ctx.restore();
			emfLog(`replayMetafile: EMF replay done, ${deferredImages.length} deferred images`);
			return { surface, deferredImages };
		} catch (err) {
			budget?.throwIfTripped();
			emfWarn('replayMetafile: EMF EXCEPTION:', err instanceof Error ? err.message : err);
			console.warn('[emf-converter] EMF conversion failed:', err instanceof Error ? err.message : err);
			return null;
		}
	}

	emfLog('replayMetafile: not EMF, trying WMF');
	try {
		const header = parseWmfHeader(view);
		if (!header) {
			emfLog('replayMetafile: parseWmfHeader returned null');
			return null;
		}
		if (header.boundsRight - header.boundsLeft <= 0 || header.boundsBottom - header.boundsTop <= 0) {
			emfLog('replayMetafile: invalid WMF dimensions');
			return null;
		}
		if (prepareBackend) await untimed(budget, prepareBackend);
		budget?.check();
		await prepareWmfReplayData(view, header.headerSize, { maxRecords: opts.maxRecords, budget });
		// The picture's size on the configured reference device (wmf-mapping.ts).
		const playback = wmfPlayback(view, header, opts.wmfReferenceDpi);
		const surface = createSurface(playback.width, playback.height);
		if (!surface) {
			return null;
		}
		prepareDrawing(surface.ctx, budget, hasWmfClipRecords(view, header.headerSize));
		surface.ctx.save();
		await runSliced(budget, replayWmfRecordsSteps(view, surface.ctx, header, surface.width, surface.height, {
			wmfReferenceDpi: opts.wmfReferenceDpi,
			wmfAnsiCodePage: opts.wmfAnsiCodePage,
			codePages: { ansi: opts.ansiCodePage, oem: opts.oemCodePage },
			maxRecords: opts.maxRecords,
			fontFamilyMap: opts.fontFamilyMap,
			gdiAntialias: opts.gdiAntialias,
			fonts: await fontCollection(opts, budget),
		}), () => encodePending(surface.ctx, budget));
		surface.ctx.restore();
		return { surface, deferredImages: [] };
	} catch (err) {
		budget?.throwIfTripped();
		emfWarn('replayMetafile: WMF EXCEPTION:', err instanceof Error ? err.message : err);
		console.warn('[emf-converter] WMF conversion failed:', err instanceof Error ? err.message : err);
		return null;
	}
}

/**
 * Keeps what a raster canvas puts off within the time limit, by reading it back, or by an estimate where a read could
 * change it. In a browser it also keeps clips that nothing is drawn under from piling up.
 */
function prepareDrawing(ctx: CanvasContext, budget: Budget | null, clips: boolean): void {
	if (isSvgContext(ctx)) {
		return;
	}
	if (clips) {
		if (budget?.timed) {
			meterCanvas(ctx, budget, true);
		}
		if (!isNodeCanvasBackendReady() && !usingSoftwareCanvas()) {
			dropIdleClips(ctx);
		}
	} else if (budget) {
		watchDrawing(ctx);
	}
}

/** Encodes the pixels an SVG surface has piled up (a no-op for a raster surface). */
async function encodePending(ctx: CanvasContext, budget: Budget | null): Promise<void> {
	if (isSvgContext(ctx)) {
		await ctx.encodePending(budget);
	}
}

/** The parsed `fonts` option (cached per array), or undefined without one. */
async function fontCollection(opts: EmfConvertOptions, budget: Budget | null): Promise<GdiFontCollection | undefined> {
	if (!opts.fonts || opts.fonts.length === 0) {
		return undefined;
	}
	const { GdiFontCollection } = await untimed(budget, () => import('./gdi-font-engine'));
	const collection = GdiFontCollection.for(opts.fonts, opts.fontSmoothing ?? 'cleartype');
	return collection.size > 0 ? collection : undefined;
}

/** Copies possibly-shared image bytes into a plain `ArrayBuffer`. */
function toPlainBuffer(data: ArrayBuffer | SharedArrayBuffer): ArrayBuffer {
	const plain = new ArrayBuffer(data.byteLength);
	new Uint8Array(plain).set(new Uint8Array(data));
	return plain;
}

// ---------------------------------------------------------------------------
// PNG output
// ---------------------------------------------------------------------------

/**
 * Draws a decoded raster image resampled per device pixel the way GDI+
 * does (see `emf-plus-image-resample.ts`), compositing the result at an
 * integer device offset under an identity transform so Canvas copies it
 * unfiltered. Returns `false`, having drawn nothing, when the backend lacks
 * the pixel access this needs or the mapping is degenerate; the caller then
 * falls back to a plain Canvas `drawImage`.
 */
function drawResampledImage(
	ctx: CanvasContext,
	decoded: { drawable: Drawable; width: number; height: number },
	spec: DeferredImageResample,
): boolean {
	const canvas = (ctx as { canvas?: { width?: unknown; height?: unknown } }).canvas;
	const surfaceW = canvas?.width;
	const surfaceH = canvas?.height;
	if (typeof surfaceW !== 'number' || typeof surfaceH !== 'number') {
		return false;
	}
	const { width, height } = decoded;
	const source = createTempCanvas(width, height);
	if (!source) {
		return false;
	}
	canvasDrawImage(source.ctx, decoded.drawable, 0, 0, width, height);
	const pixels = canvasGetImageData(source.ctx, 0, 0, width, height);
	const block = resampleImage(pixels.data, width, height, spec, { w: surfaceW, h: surfaceH });
	if (!block) {
		return false;
	}
	const out = createTempCanvas(block.w, block.h);
	if (!out) {
		return false;
	}
	canvasPutImageData(out.ctx, createImageDataCompat(block.rgba, block.w, block.h), 0, 0);
	ctx.save();
	ctx.setTransform(1, 0, 0, 1, 0, 0);
	ctx.imageSmoothingEnabled = false;
	canvasDrawImage(ctx, out.canvas, block.x, block.y, block.w, block.h);
	ctx.restore();
	return true;
}

/**
 * Processes images whose drawing was deferred during the synchronous record
 * replay pass. Each entry may be a raster image (PNG/BMP bytes) or an
 * embedded metafile that must be recursively converted before it can be drawn.
 *
 * The canvas transform is set per-image so the bitmap lands at the correct
 * position, then reset to identity when all images have been drawn.
 */
async function processDeferredImages(
	ctx: CanvasContext,
	deferredImages: DeferredImageDraw[],
	recursionDepth: number,
	budget: Budget | null,
): Promise<boolean> {
	emfLog(`processDeferredImages: ${deferredImages.length} deferred images (recursionDepth=${recursionDepth})`);
	let complete = true;
	for (let idx = 0; idx < deferredImages.length; idx++) {
		let img = deferredImages[idx];
		budget?.check();
		try {
			const plainBuffer = toPlainBuffer(img.imageData);
			// Restore the affine transform active when the draw was recorded.
			ctx.setTransform(...img.transform);

			let bytes = plainBuffer;
			let mime: string | undefined;
			if (img.isMetafile) {
				if (recursionDepth >= MAX_METAFILE_RECURSION) {
					emfWarn(`  Deferred image [${idx}]: skipping embedded metafile, recursion depth ${recursionDepth}`);
					continue;
				}
				const nested = await convertPng(plainBuffer, withBudget({}, budget), recursionDepth + 1);
				if (!nested) {
					emfWarn(`  Deferred image [${idx}]: metafile conversion returned null`);
					complete = false;
					continue;
				}
				mime = nested.mimeType;
				bytes = toPlainBuffer(nested.data.buffer);
			}
			if (img.effect && !img.isMetafile) {
				const pixels = await decodeToRgba(bytes);
				if (pixels) {
					const effected = effectedDraw({ kind: 'plus-image', type: 1, data: img.imageData }, { kind: 'bitmap', rgba: pixels.data, width: pixels.width, height: pixels.height }, img.effect, img, img.effectSource);
					if (effected) {
						const { encodePng } = await import('./png-encoder');
						bytes = toPlainBuffer((await encodePng(effected.bitmap.rgba, effected.bitmap.width, effected.bitmap.height)).buffer);
						img = effected.draw;
						ctx.setTransform(...img.transform);
					}
					mime = 'image/png';
				}
			}
			const decoded = await decodeDeferredImageBytes(bytes, mime);
			if (decoded) {
				if (!(img.resample && drawResampledImage(ctx, decoded, img.resample))) {
					canvasDrawImage(ctx, decoded.drawable, img.dx, img.dy, img.dw, img.dh);
				}
				decoded.close();
			} else {
				emfWarn(`  Deferred image [${idx}]: no image decoder available`);
				complete = false;
			}
		} catch (imgErr) {
			budget?.throwIfTripped();
			complete = false;
			const errMsg = imgErr instanceof Error ? imgErr.message : String(imgErr);
			emfWarn(`  Deferred image [${idx}]: DRAW FAILED: ${errMsg}`);
			console.warn(
				'[emf-converter] Deferred image draw failed:',
				errMsg,
				`(isMetafile=${img.isMetafile}, dataLen=${img.imageData.byteLength})`,
			);
		}
	}
	// Reset to identity so subsequent callers start with a clean transform.
	ctx.setTransform(1, 0, 0, 1, 0, 0);
	return complete;
}

/** Output formats of {@link convertMetafile}. */
export type MetafileOutputFormat = 'png' | 'jpeg' | 'webp' | 'svg';

/** Options for {@link convertMetafile}: the target `format` plus that format's options. */
export type ConvertOptions =
	| (EmfConvertOptions & { format?: 'png' })
	| (JpegConvertOptions & { format: 'jpeg' })
	| (WebpConvertOptions & { format: 'webp' })
	| (SvgConvertOptions & { format: 'svg' });

/** An encoded image produced by {@link convertMetafile}. */
export interface ConvertedImage {
	format: MetafileOutputFormat;
	/** `image/png`, `image/jpeg`, `image/webp` or `image/svg+xml`. */
	mimeType: string;
	/** The file bytes (UTF-8 markup for SVG). */
	data: Uint8Array;
	/** Pixel size of the raster, or the SVG's `width`/`height`. */
	width: number;
	height: number;
}

/** Straight (non-premultiplied) RGBA pixels, row-major and top-down, like `ImageData`. */
export interface RgbaImage {
	data: Uint8ClampedArray;
	width: number;
	height: number;
}

const MIME_TYPES: Record<MetafileOutputFormat, string> = {
	png: 'image/png',
	jpeg: 'image/jpeg',
	webp: 'image/webp',
	svg: 'image/svg+xml',
};

/**
 * Converts an EMF or WMF file (format auto-detected) to PNG, JPEG, WebP or SVG
 * bytes. This is the binary form of the `*DataUrl` functions: write
 * `data` to a file, wrap it in a `Blob`, or send it over the network
 * without the base64 round trip.
 *
 * PNG, JPEG and WebP are encoded by the bundled encoders, so the bytes are the
 * same in browsers and Node.js. The `null` cases are those of
 * {@link convertMetafileToDataUrl} (raster) and {@link convertMetafileToSvg}
 * (SVG).
 *
 * @param input   - The file: an `ArrayBuffer`, typed array / Node `Buffer`,
 *   or `Blob`. Gzip-compressed `.emz` / `.wmz` files are inflated first.
 * @param options - `format` (default `'png'`) and that format's options.
 * @param recursionDepth - Internal: tracks nested embedded-metafile depth.
 */
export async function convertMetafile(
	input: MetafileInput,
	options?: ConvertOptions,
	recursionDepth: number = 0,
): Promise<ConvertedImage | null> {
	const format = options?.format ?? 'png';
	const budget = budgetFor(options as InternalOptions);
	budget?.check();
	options = withBudget(options, budget);
	if (format === 'svg') {
		const svg = await replayToSvgContext(input, options as SvgConvertOptions, recursionDepth);
		if (!svg) {
			return null;
		}
		budget?.check();
		const markup = svgTreeToString(await svg.toTree({ includeSize: (options as SvgConvertOptions).includeSize, budget }));
		budget?.check();
		return { format, mimeType: MIME_TYPES.svg, data: new TextEncoder().encode(markup), width: svg.canvas.width, height: svg.canvas.height };
	}
	if (options?.format === 'jpeg') return convertJpeg(input, options, recursionDepth);
	if (options?.format === 'webp') return convertWebp(input, options, recursionDepth);
	return convertPng(input, options, recursionDepth);
}

type RasterFormat = Exclude<MetafileOutputFormat, 'svg'>;
type RasterEncoder = (image: RgbaImage, budget: Budget | null) => Promise<Uint8Array>;

async function encodeRaster(
	input: MetafileInput,
	options: EmfConvertOptions | undefined,
	recursionDepth: number,
	format: RasterFormat,
	encode: RasterEncoder,
): Promise<ConvertedImage | null> {
	const budget = budgetFor(options);
	options = withBudget(options, budget);
	const image = await convertMetafileToImageData(input, options, recursionDepth);
	if (!image) {
		return null;
	}
	try {
		const { width, height } = image;
		budget?.check();
		const data = await encode(image, budget);
		budget?.check();
		return { format, mimeType: MIME_TYPES[format], data, width, height };
	} catch (err) {
		budget?.throwIfTripped();
		emfWarn('convertMetafile: EXCEPTION:', err instanceof Error ? err.message : err);
		console.warn('[emf-converter] Conversion failed:', err instanceof Error ? err.message : err);
		return null;
	}
}

function convertPng(input: MetafileInput, options?: EmfConvertOptions, depth = 0): Promise<ConvertedImage | null> {
	return encodeRaster(input, options, depth, 'png', async ({ data, width, height }, budget) => {
		const { encodePng } = await untimed(budget, () => import('./png-encoder'));
		return runSync(budget, () => encodePng(data, width, height));
	});
}

function convertJpeg(input: MetafileInput, options?: JpegConvertOptions, depth = 0): Promise<ConvertedImage | null> {
	return encodeRaster(input, options, depth, 'jpeg', async ({ data, width, height }, budget) => {
		const { encodeJpeg } = await untimed(budget, () => import('./jpeg-encoder'));
		return runSync(budget, () => encodeJpeg(data, width, height, {
			quality: options?.quality,
			background: parseBackground(options?.background),
			chromaSubsampling: options?.chromaSubsampling,
		}));
	});
}

function convertWebp(input: MetafileInput, options?: WebpConvertOptions, depth = 0): Promise<ConvertedImage | null> {
	return encodeRaster(input, options, depth, 'webp', async ({ data, width, height }, budget) => {
		const { encodeWebp } = await untimed(budget, () => import('./webp-encoder'));
		return runSync(budget, () => encodeWebp(data, width, height, {
			lossy: options?.lossless === false,
			quality: options?.quality,
		}));
	});
}

/**
 * Renders an EMF or WMF file (format auto-detected) to raw RGBA pixels, the
 * same rendering the PNG output encodes. Hand the result to `putImageData`,
 * `sharp(data, { raw: { width, height, channels: 4 } })` or any other encoder.
 *
 * @param input - As for {@link convertMetafile}.
 * @returns Straight (non-premultiplied) RGBA, or `null` in the cases listed
 *   on {@link convertMetafileToDataUrl}.
 */
export async function convertMetafileToImageData(
	input: MetafileInput,
	options?: EmfConvertOptions,
	recursionDepth: number = 0,
): Promise<RgbaImage | null> {
	const budget = budgetFor(options as InternalOptions);
	budget?.check();
	const buffer = await readMetafileInput(input);
	budget?.check();
	const raster = buffer ? await renderRaster(buffer, withBudget(options, budget), recursionDepth, 'convertMetafileToImageData') : null;
	if (!raster) {
		return null;
	}
	try {
		const { canvas, ctx } = raster;
		const data = (canvas as unknown) instanceof SoftwareRasterCanvas
			? new Uint8ClampedArray((canvas as unknown as SoftwareRasterCanvas).pixels)
			: canvasGetImageData(ctx, 0, 0, canvas.width, canvas.height).data;
		return { data, width: canvas.width, height: canvas.height };
	} catch (err) {
		budget?.throwIfTripped();
		emfWarn('convertMetafileToImageData: EXCEPTION:', err instanceof Error ? err.message : err);
		console.warn('[emf-converter] Conversion failed:', err instanceof Error ? err.message : err);
		return null;
	}
}

/**
 * Converts an EMF (Enhanced Metafile) or WMF (Windows Metafile) file to a
 * PNG data-URL string, auto-detecting which of the two formats it is.
 *
 * Detection tries the EMF path first: {@link parseEmfHeader} is a cheap,
 * side-effect-free probe that returns `null` immediately unless the buffer
 * starts with a valid `EMR_HEADER` record, so it doubles as a safe format
 * sniff. When that probe fails, the buffer is parsed as WMF instead.
 *
 * Returns `null` when:
 * - The buffer matches neither a valid EMF header nor a valid WMF header.
 * - The logical bounds are zero-sized or negative.
 * - No canvas API is available (browser/worker canvas, or the optional
 *   `@napi-rs/canvas` package in plain Node.js) AND the drawing contains
 *   text or an image format only a canvas can decode (JPEG, GIF, ...).
 *   Without a canvas the built-in pure-JavaScript rasteriser renders
 *   everything else (vectors, clipping, gradients, bitmaps, PNG/BMP
 *   images, every raster operation), but it has no font engine, so rather
 *   than return an image silently missing its text it returns `null`. SVG
 *   output ({@link convertMetafileToSvg}) needs no canvas at all.
 *
 * @param input   - The raw EMF or WMF file, as for {@link convertMetafile}.
 * @param options - Optional {@link EmfConvertOptions} controlling output size,
 *   DPI scale, record limits, and font mapping.
 * @returns A `data:image/png;base64,...` string, or `null` on failure.
 */
export async function convertMetafileToDataUrl(input: MetafileInput, options?: EmfConvertOptions): Promise<string | null> {
	return toDataUrl(await convertPng(input, { ...options }));
}

/**
 * Converts an EMF or WMF file (format auto-detected) to a JPEG data URL.
 *
 * The drawing is rendered exactly as for {@link convertMetafileToDataUrl}
 * (same options, same backends, same `null` cases) and encoded by the
 * bundled baseline JPEG encoder, so the bytes do not depend on the canvas
 * backend. JPEG has no transparency: the metafile's transparent background
 * and any translucent pixels are composited over
 * {@link JpegConvertOptions.background} (white by default).
 *
 * @param input   - The raw EMF or WMF file, as for {@link convertMetafile}.
 * @param options - Optional {@link JpegConvertOptions}.
 * @returns A `data:image/jpeg;base64,...` string, or `null` on failure.
 */
export async function convertMetafileToJpegDataUrl(
	input: MetafileInput,
	options?: JpegConvertOptions,
): Promise<string | null> {
	return toDataUrl(await convertJpeg(input, { ...options }));
}

function toDataUrl(image: ConvertedImage | null): string | null {
	return image ? `data:${image.mimeType};base64,${bytesToBase64(image.data)}` : null;
}

/**
 * Converts an EMF or WMF buffer (format auto-detected) to a WebP data URL.
 *
 * The drawing is rendered exactly as for {@link convertMetafileToDataUrl}
 * (same options, same backends, same `null` cases) and encoded by the
 * bundled WebP encoder, so the bytes do not depend on the canvas backend.
 * The default is lossless WebP, which keeps the pixels and the transparent
 * background exactly; set {@link WebpConvertOptions.lossless} to `false`
 * for smaller, lossy output (transparency is still kept).
 *
 * @param input   - The raw EMF or WMF file, as for {@link convertMetafile}.
 * @param options - Optional {@link WebpConvertOptions}.
 * @returns A `data:image/webp;base64,...` string, or `null` on failure.
 */
export async function convertMetafileToWebpDataUrl(
	input: MetafileInput,
	options?: WebpConvertOptions,
): Promise<string | null> {
	return toDataUrl(await convertWebp(input, { ...options }));
}

/** Parses a `#rgb` / `#rrggbb` background colour; anything else is white. */
function parseBackground(color: string | undefined): [number, number, number] {
	if (color === undefined) {
		return [255, 255, 255];
	}
	const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim())?.[1];
	if (!hex) {
		emfWarn(`convertMetafileToJpegDataUrl: background "${color}" is not #rgb or #rrggbb; using white`);
		return [255, 255, 255];
	}
	const full = hex.length === 3 ? [...hex].map((c) => c + c).join('') : hex;
	return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)) as [number, number, number];
}

/**
 * Replays a metafile onto a raster canvas for PNG or JPEG output, with
 * deferred images drawn. Returns `null` for an invalid metafile, or when the
 * software rasteriser would have to drop text or an image it cannot decode.
 */
async function renderRaster(
	buffer: ArrayBuffer,
	options: EmfConvertOptions | undefined,
	recursionDepth: number,
	caller: string,
): Promise<{ canvas: AnyCanvas; ctx: CanvasContext } | null> {
	const budget = budgetFor(options as InternalOptions);
	if (recursionDepth > MAX_METAFILE_RECURSION) {
		emfWarn(`${caller}: recursion depth ${recursionDepth} exceeds limit ${MAX_METAFILE_RECURSION}`);
		return null;
	}
	// Raster output reproduces what Windows paints unless smoothing is asked for.
	const opts: EmfConvertOptions = { ...options, gdiAntialias: options?.gdiAntialias ?? false };
	budget?.check();
	let canvas: AnyCanvas | null = null;
	const result = await replayMetafile(
		buffer,
		opts,
		(w, h) => {
			const setup = createCanvas(
				w,
				h,
				opts.maxWidth,
				opts.maxHeight,
				opts.dpiScale ?? DEFAULT_DPI_SCALE,
				opts.maxCanvasDimension,
			);
			if (!setup) {
				return null;
			}
			canvas = setup.canvas;
			return { ctx: setup.ctx, width: setup.canvas.width, height: setup.canvas.height };
		},
		// Resolve (and cache) the optional Node.js canvas backend once the header
		// is validated, before any synchronous replay work begins.
		ensureNodeCanvasModule,
	);
	if (!result || !canvas) {
		return null;
	}
	try {
		const complete = await processDeferredImages(result.surface.ctx, result.deferredImages, recursionDepth, budget);
		const soft = (canvas as unknown) instanceof SoftwareRasterCanvas ? (canvas as unknown as SoftwareRasterCanvas) : null;
		if (soft && (soft.textDraws > 0 || !complete)) {
			// The software rasteriser has no font engine, and no decoder for
			// JPEG/GIF/TIFF: an image missing text or an image would be silently
			// wrong, so refuse it (SVG output renders both).
			emfWarn(
				`${caller}: no canvas backend and the drawing ${
					soft.textDraws > 0 ? `contains text (${soft.textDraws} runs)` : 'contains an image only a canvas can decode'
				}; install @napi-rs/canvas for raster output, or use SVG output`,
			);
			return null;
		}
		return { canvas, ctx: result.surface.ctx };
	} catch (err) {
		budget?.throwIfTripped();
		emfWarn(`${caller}: EXCEPTION:`, err instanceof Error ? err.message : err);
		console.warn('[emf-converter] Conversion failed:', err instanceof Error ? err.message : err);
		return null;
	}
}

// ---------------------------------------------------------------------------
// SVG output
// ---------------------------------------------------------------------------

let svgDocumentCounter = 0;

export { sniffImageMime };


/** Returns the straight RGBA buffer when a decoded drawable already holds raw pixels. */
function decodedDrawableRgba(drawable: Drawable): Uint8ClampedArray | null {
	return typeof drawable === 'object' && drawable !== null && 'data' in drawable && drawable.data instanceof Uint8ClampedArray
		? drawable.data
		: null;
}

/**
 * Decodes image bytes to straight RGBA using the bundled image decoders,
 * anything else through the canvas backend when one exists.
 */
async function decodeToRgba(bytes: ArrayBuffer): Promise<{ data: Uint8ClampedArray; width: number; height: number } | null> {
	const builtIn = await decodeImageBytesBuiltIn(new Uint8Array(bytes));
	if (builtIn || usingSoftwareCanvas()) {
		return builtIn;
	}
	const decoded = await decodeDeferredImageBytes(bytes);
	if (!decoded) {
		return null;
	}
	try {
		const direct = decodedDrawableRgba(decoded.drawable);
		if (direct) {
			return { data: direct, width: decoded.width, height: decoded.height };
		}
		const temp = createTempCanvas(decoded.width, decoded.height);
		if (!temp) {
			return null;
		}
		canvasDrawImage(temp.ctx, decoded.drawable, 0, 0, decoded.width, decoded.height);
		const px = canvasGetImageData(temp.ctx, 0, 0, decoded.width, decoded.height);
		return { data: px.data, width: decoded.width, height: decoded.height };
	} finally {
		decoded.close();
	}
}

/**
 * `imageResampling: 'exact'`: resamples a deferred EMF+ image draw per
 * device pixel the way GDI+ does (`emf-plus-image-resample.ts`, the same
 * model the PNG output uses), returning the device-space block to embed at
 * identity, or `null` when the image cannot be decoded here.
 */
async function resampleExact(
	bytes: ArrayBuffer,
	spec: DeferredImageResample,
	surface: { width: number; height: number },
): Promise<{ x: number; y: number; w: number; h: number; rgba: Uint8ClampedArray } | null> {
	const pixels = await decodeToRgba(bytes);
	if (!pixels) {
		return null;
	}
	return resampleImage(pixels.data, pixels.width, pixels.height, spec, { w: surface.width, h: surface.height });
}

/**
 * Resolves deferred image draws into their reserved SVG slots (so each keeps
 * its recorded z-order and clip): browser-native formats are embedded
 * verbatim, BMP is decoded in JS, embedded metafiles become nested SVG, and
 * anything else (e.g. TIFF) is decoded through the canvas backend when one
 * exists.
 */
async function processDeferredImagesSvg(
	svg: SvgContext,
	deferredImages: DeferredImageDraw[],
	options: SvgConvertOptions,
	recursionDepth: number,
	budget: Budget | null,
): Promise<void> {
	for (let idx = 0; idx < deferredImages.length; idx++) {
		let img = deferredImages[idx];
		budget?.check();
		try {
			let bytes = toPlainBuffer(img.imageData);
			if (img.effect && !img.isMetafile) {
				const pixels = await decodeToRgba(bytes);
				if (pixels) {
					const effected = effectedDraw({ kind: 'plus-image', type: 1, data: img.imageData }, { kind: 'bitmap', rgba: pixels.data, width: pixels.width, height: pixels.height }, img.effect, img, img.effectSource);
					if (effected) {
						const { encodePng } = await import('./png-encoder');
						bytes = toPlainBuffer((await encodePng(effected.bitmap.rgba, effected.bitmap.width, effected.bitmap.height)).buffer);
						img = effected.draw;
					}
				}
			}
			let payload: ImagePayload | null = null;
			if (img.isMetafile) {
				if (recursionDepth >= MAX_METAFILE_RECURSION) {
					emfWarn(`  Deferred image [${idx}]: skipping embedded metafile, recursion depth ${recursionDepth}`);
					continue;
				}
				const nested = await convertMetafileToSvgTree(
					bytes,
					// The draw's rectangle was computed for the nested picture's bounds.
					{ ...options, viewport: undefined, includeSize: true, idPrefix: undefined },
					recursionDepth + 1,
				);
				if (nested) {
					payload = { kind: 'url', url: svgTreeToDataUrl(nested) };
				}
			} else {
				const u8 = new Uint8Array(bytes);
				const mime = sniffImageMime(u8);
				if (mime) {
					payload = { kind: 'encoded', bytes: u8, mime };
				} else {
					payload = decodeBmpFile(bytes);
					if (!payload) {
						const decoded = await decodeDeferredImageBytes(bytes);
						if (decoded) {
							try {
								const direct = decodedDrawableRgba(decoded.drawable);
								if (direct) {
									payload = {
										kind: 'rgba',
										data: direct,
										width: decoded.width,
										height: decoded.height,
									};
								} else {
									const temp = createCanvas(decoded.width, decoded.height, undefined, undefined, 1);
									if (temp) {
										canvasDrawImage(temp.ctx, decoded.drawable, 0, 0, decoded.width, decoded.height);
										const px = temp.ctx.getImageData(0, 0, decoded.width, decoded.height);
										payload = {
											kind: 'rgba',
											data: px.data as Uint8ClampedArray,
											width: decoded.width,
											height: decoded.height,
										};
									}
								}
							} finally {
								decoded.close();
							}
						}
					}
				}
			}
			if (!payload) {
				emfWarn(`  Deferred image [${idx}]: unsupported image data for SVG output`);
				continue;
			}
			const slot = (img.svgSlot as SvgNode | undefined) ?? svg.reserveSlot();
			if (img.resample && options.imageResampling === 'exact' && !img.isMetafile) {
				const block = await resampleExact(bytes, img.resample, svg.canvas);
				if (block) {
					svg.fillSlot(slot, { kind: 'rgba', data: block.rgba, width: block.w, height: block.h }, [1, 0, 0, 1, 0, 0], block.x, block.y, block.w, block.h);
					continue;
				}
				emfWarn(`  Deferred image [${idx}]: exact resampling unavailable (image not decodable here); renderer scaling used`);
			}
			const natural = img.resample ? payloadSize(payload) : null;
			if (img.resample && natural) {
				// Exact source-rect → device mapping (crop, rotation, shear);
				// the browser's own smooth scaling stands in for GDI+'s kernel.
				const r = img.resample;
				svg.fillSlotCropped(slot, payload, r.toDevice, natural, r.srcX, r.srcY, r.srcW, r.srcH);
			} else {
				svg.fillSlot(slot, payload, img.transform, img.dx, img.dy, img.dw, img.dh);
			}
		} catch (err) {
			budget?.throwIfTripped();
			emfWarn(`  Deferred image [${idx}]: SVG embed failed: ${err instanceof Error ? err.message : err}`);
		}
	}
}

/**
 * Converts an EMF or WMF file (format auto-detected) into an SVG document
 * tree, the common source for every SVG output form: serialise it with
 * {@link svgTreeToString} / {@link svgTreeToDataUrl}, render it in React
 * with {@link svgTreeToReact}, or generate component source with
 * {@link svgTreeToJsx}.
 *
 * This needs no canvas implementation: vectors, text, gradients, clipping,
 * and bitmaps are all recorded in pure JavaScript, and destination-reading
 * raster operations are evaluated exactly against a raster mirror of the
 * drawing (see {@link SvgConvertOptions.exactRasterOps}), which is the
 * canvas backend when one exists (it also measures text) and the built-in
 * pure-JavaScript rasteriser otherwise.
 *
 * @returns The root `<svg>` node, or `null` for an invalid/empty metafile.
 */
export async function convertMetafileToSvgTree(
	buffer: MetafileInput,
	options?: SvgConvertOptions,
	recursionDepth: number = 0,
): Promise<SvgNode | null> {
	const budget = budgetFor(options as InternalOptions);
	const svg = await replayToSvgContext(buffer, withBudget(options, budget), recursionDepth);
	if (!svg) {
		return null;
	}
	const tree = await svg.toTree({ includeSize: options?.includeSize, budget });
	budget?.check();
	return tree;
}

/**
 * Replays a metafile onto a new {@link SvgContext} (deferred images
 * included) and returns the context itself, whose `shadow` holds the raster
 * mirror. Internal: {@link convertMetafileToSvgTree} is the public entry.
 */
export async function replayToSvgContext(
	input: MetafileInput,
	options?: SvgConvertOptions,
	recursionDepth: number = 0,
): Promise<SvgContext | null> {
	const budget = budgetFor(options as InternalOptions);
	budget?.check();
	if (recursionDepth > MAX_METAFILE_RECURSION) {
		return null;
	}
	const buffer = await readMetafileInput(input);
	budget?.check();
	if (!buffer) {
		return null;
	}
	const opts = withBudget(options ?? {}, budget);
	const dpiScale = opts.dpiScale ?? DEFAULT_DPI_SCALE;
	const documentNumber = opts.idPrefix === undefined ? ++svgDocumentCounter : 0;
	const idPrefix = opts.idPrefix ?? `emf${documentNumber}-`;
	let svg: SvgContext | null = null;
	try {
		const { SvgContext } = await untimed(budget, () => import('./svg-context'));
		const result = await replayMetafile(
			buffer,
			opts,
			(lw, lh) => {
				const size = computeSurfaceSize(lw, lh, opts.maxWidth, opts.maxHeight, dpiScale, opts.maxCanvasDimension);
				const shadow =
					opts.exactRasterOps === false
						? null
						: (createCanvas(lw, lh, opts.maxWidth, opts.maxHeight, dpiScale, opts.maxCanvasDimension)?.ctx ?? null);
				if (budget?.timed && shadow) {
					meterCanvas(shadow, budget, false);
				}
				svg = new SvgContext(size.w, size.h, {
					shadow,
					idPrefix,
					imageResampling: opts.imageResampling,
					nonScalingHairlines: opts.nonScalingHairlines,
					textPositionLists: opts.textPositionLists,
				});
				return { ctx: svg as unknown as CanvasContext, width: size.w, height: size.h };
			},
			opts.exactRasterOps === false ? undefined : ensureNodeCanvasModule,
		);
		if (!result || !svg) {
			return null;
		}
		const target: SvgContext = svg;
		await processDeferredImagesSvg(target, result.deferredImages, opts, recursionDepth, budget);
		return target;
	} catch (err) {
		// An aborted conversion hands its auto-numbered id prefix back (when no
		// later conversion has taken the next number), so aborts leave no gap.
		if (documentNumber !== 0 && svgDocumentCounter === documentNumber) {
			svgDocumentCounter--;
		}
		throw err;
	}
}

/**
 * Converts an EMF or WMF file into standalone SVG markup
 * (`<svg xmlns="http://www.w3.org/2000/svg" ...>...</svg>`).
 *
 * @returns The SVG markup, or `null` for an invalid/empty metafile.
 */
export async function convertMetafileToSvg(buffer: MetafileInput, options?: SvgConvertOptions): Promise<string | null> {
	const tree = await convertMetafileToSvgTree(buffer, options);
	return tree ? svgTreeToString(tree) : null;
}

/**
 * Converts an EMF or WMF file into a base64 SVG data URL
 * (`data:image/svg+xml;base64,...`), usable directly as an `<img src>`.
 *
 * @returns The data URL, or `null` for an invalid/empty metafile.
 */
export async function convertMetafileToSvgDataUrl(
	buffer: MetafileInput,
	options?: SvgConvertOptions,
): Promise<string | null> {
	const markup = await convertMetafileToSvg(buffer, options);
	return markup ? svgMarkupToDataUrl(markup) : null;
}
