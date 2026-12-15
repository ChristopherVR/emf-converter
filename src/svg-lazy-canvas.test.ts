/**
 * Lazy loading of the optional `@napi-rs/canvas` Node backend on the SVG/PDF
 * paths: converting with `exactRasterOps: false` (or rejecting invalid input)
 * must not import `@napi-rs/canvas`, while `exactRasterOps: true` and raster
 * output still load it lazily on demand — including after an earlier
 * `exactRasterOps: false` conversion in the same process.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { loadNodeCanvasSpy } = vi.hoisted(() => ({
	loadNodeCanvasSpy: vi.fn<() => Promise<typeof import('@napi-rs/canvas')>>(),
}));

vi.mock('./node-canvas-loader', () => ({
	loadNodeCanvasModule: () => loadNodeCanvasSpy(),
}));

function load(rel: string): ArrayBuffer {
	const bytes = readFileSync(fileURLToPath(new URL(rel, import.meta.url)));
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

const crownWmf = () => load('./__fixtures__/sample-crown.wmf');
const ellipseEmf = () => load('./__fixtures__/gdi/rotate-ellipse-40deg.emf');
const alphaBlendEmf = () => load('./__fixtures__/gdi/emfrec-alphablend.emf');
const rop3Emf = () => load('./__fixtures__/gdi/rop3-stretchblt.emf');
const nestedMetafileEmf = () => load('./__fixtures__/gdi/gpx-metafile-scaled.emf');
const drawImagePngEmf = () => load('./__fixtures__/gdi/image-draw-png.emf');
const imageEffectEmf = () => load('./__fixtures__/gdi/plus-only-effect-colorcurve-contrast-50.emf');
const compressedTextureEmf = () => load('./__fixtures__/gdi/texture-fill-compressed.emf');
const arithJpegEmf = () => load('./__fixtures__/gdi/codec-jpeg-arith-prog-420-dri2-playback.emf');

function emptyBoundsEmf(): ArrayBuffer {
	const buf = new ArrayBuffer(108);
	const v = new DataView(buf);
	v.setUint32(0, 1, true); // EMR_HEADER
	v.setUint32(4, 108, true); // nSize
	// MS-EMF rclBounds is inclusive-inclusive; right < left and empty rclFrame yield null bounds.
	v.setInt32(8, 0, true); // left
	v.setInt32(12, 0, true); // top
	v.setInt32(16, -1, true); // right
	v.setInt32(20, -1, true); // bottom
	v.setUint32(40, 0x464d4520, true); // dSignature (" EMF")
	v.setUint32(44, 0x00010000, true); // nVersion
	v.setUint32(48, 108, true); // nBytes
	v.setUint32(52, 1, true); // nRecords
	return buf;
}

describe('lazy @napi-rs/canvas loading for SVG/PDF conversion', () => {
	beforeEach(() => {
		vi.resetModules();
		loadNodeCanvasSpy.mockReset();
		loadNodeCanvasSpy.mockImplementation(() => import('@napi-rs/canvas'));
	});

	it('does not import @napi-rs/canvas when converting EMF or WMF to SVG with exactRasterOps: false', async () => {
		const { convertMetafileToSvg } = await import('./index');
		const { isNodeCanvasBackendReady } = await import('./emf-canvas-helpers');

		const emfSvg = await convertMetafileToSvg(ellipseEmf(), { exactRasterOps: false });
		const wmfSvg = await convertMetafileToSvg(crownWmf(), { exactRasterOps: false });

		expect(emfSvg).toMatch(/^<svg /);
		expect(emfSvg).toContain('<path ');
		expect(wmfSvg).toMatch(/^<svg /);
		expect(wmfSvg).toContain('<path ');
		expect(loadNodeCanvasSpy).not.toHaveBeenCalled();
		expect(isNodeCanvasBackendReady()).toBe(false);
	});

	it('does not import @napi-rs/canvas across all SVG and PDF entry points (including nested metafiles) with exactRasterOps: false', async () => {
		const {
			convertMetafile,
			convertMetafileToPdf,
			convertMetafileToSvgDataUrl,
			convertMetafileToSvgTree,
		} = await import('./index');

		const [svgImg, dataUrl, tree, nestedTree, pdf] = await Promise.all([
			convertMetafile(ellipseEmf(), { format: 'svg', exactRasterOps: false }),
			convertMetafileToSvgDataUrl(crownWmf(), { exactRasterOps: false }),
			convertMetafileToSvgTree(ellipseEmf(), { exactRasterOps: false }),
			convertMetafileToSvgTree(nestedMetafileEmf(), { exactRasterOps: false }),
			convertMetafileToPdf(ellipseEmf(), { exactRasterOps: false }),
		]);

		expect(svgImg?.format).toBe('svg');
		expect(svgImg?.data.byteLength).toBeGreaterThan(0);
		expect(dataUrl).toMatch(/^data:image\/svg\+xml;base64,/);
		expect(tree?.tag).toBe('svg');
		expect(nestedTree?.tag).toBe('svg');
		expect(pdf?.byteLength).toBeGreaterThan(0);
		expect(loadNodeCanvasSpy).not.toHaveBeenCalled();
	});

	it('does not import @napi-rs/canvas for invalid, empty, or empty-bounds input even with default options', async () => {
		const { convertMetafileToDataUrl, convertMetafileToSvg } = await import('./index');
		const garbage = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer;

		await expect(convertMetafileToSvg(new ArrayBuffer(0))).resolves.toBeNull();
		await expect(convertMetafileToSvg(garbage)).resolves.toBeNull();
		await expect(convertMetafileToSvg(emptyBoundsEmf())).resolves.toBeNull();
		await expect(convertMetafileToDataUrl(new ArrayBuffer(0))).resolves.toBeNull();
		await expect(convertMetafileToDataUrl(garbage)).resolves.toBeNull();
		await expect(convertMetafileToDataUrl(emptyBoundsEmf())).resolves.toBeNull();
		expect(loadNodeCanvasSpy).not.toHaveBeenCalled();
	});

	it('handles exact image resampling, image effects, and gdiAntialias: false with exactRasterOps: false without loading @napi-rs/canvas', async () => {
		const { convertMetafileToSvg } = await import('./index');

		const resampled = await convertMetafileToSvg(drawImagePngEmf(), {
			exactRasterOps: false,
			imageResampling: 'exact',
			dpiScale: 1,
		});
		const effected = await convertMetafileToSvg(imageEffectEmf(), { exactRasterOps: false });
		const aliased = await convertMetafileToSvg(ellipseEmf(), { exactRasterOps: false, gdiAntialias: false });

		expect(resampled).toContain('<image ');
		expect(resampled).toContain('href="data:image/png;base64,');
		expect(effected).toContain('<image ');
		expect(aliased).toMatch(/^<svg /);
		expect(loadNodeCanvasSpy).not.toHaveBeenCalled();
	});

	it('does not attempt to load a missing @napi-rs/canvas when exactRasterOps is false', async () => {
		loadNodeCanvasSpy.mockRejectedValue(new Error("Cannot find module '@napi-rs/canvas' (simulated)"));
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const { convertMetafileToSvg } = await import('./index');
			const svg = await convertMetafileToSvg(ellipseEmf(), { exactRasterOps: false });
			expect(svg).toMatch(/^<svg /);
			expect(loadNodeCanvasSpy).not.toHaveBeenCalled();
			expect(warnSpy).not.toHaveBeenCalled();
		} finally {
			warnSpy.mockRestore();
		}
	});

	it('lazily loads @napi-rs/canvas when exactRasterOps: true or raster output runs after exactRasterOps: false', async () => {
		const { convertMetafileToDataUrl, convertMetafileToSvg } = await import('./index');
		const { replayToSvgContext } = await import('./emf-converter');
		const { isNodeCanvasBackendReady } = await import('./emf-canvas-helpers');
		const { SoftwareRasterContext } = await import('./software-raster');

		// 1. Pure-SVG conversion with AlphaBlend populates the scratch cache on the software backend without loading @napi-rs/canvas.
		const fastSvg = await convertMetafileToSvg(alphaBlendEmf(), { exactRasterOps: false });
		expect(fastSvg).toMatch(/^<svg /);
		expect(loadNodeCanvasSpy).not.toHaveBeenCalled();
		expect(isNodeCanvasBackendReady()).toBe(false);

		// 2. Subsequent exactRasterOps: true SVG conversion lazily loads @napi-rs/canvas once and uses it for the shadow mirror.
		const exactCtx = await replayToSvgContext(rop3Emf(), { dpiScale: 1 });
		expect(exactCtx).not.toBeNull();
		expect(exactCtx!.shadow).not.toBeNull();
		expect(exactCtx!.shadow).not.toBeInstanceOf(SoftwareRasterContext);
		expect(loadNodeCanvasSpy).toHaveBeenCalledTimes(1);
		expect(isNodeCanvasBackendReady()).toBe(true);

		// 3. Subsequent raster conversion on the same AlphaBlend fixture succeeds without hitting a stale software scratch canvas.
		const png = await convertMetafileToDataUrl(alphaBlendEmf(), { dpiScale: 1 });
		expect(png).toMatch(/^data:image\/png;base64,iVBORw0KGgo/);
		expect(loadNodeCanvasSpy).toHaveBeenCalledTimes(1);
	});

	it('coalesces concurrent backend loads into a single dynamic import', async () => {
		const { convertMetafileToSvg } = await import('./index');

		const [a, b] = await Promise.all([
			convertMetafileToSvg(ellipseEmf()),
			convertMetafileToSvg(crownWmf()),
		]);

		expect(a).toMatch(/^<svg /);
		expect(b).toMatch(/^<svg /);
		expect(loadNodeCanvasSpy).toHaveBeenCalledTimes(1);
	});

	it('keeps compressed EMF+ texture/image pre-decoding intact when @napi-rs/canvas loads concurrently', async () => {
		const { preDecodeEmfPlusTextures } = await import('./emf-plus-texture-predecode');
		const { ensureNodeCanvasModule } = await import('./emf-canvas-helpers');
		const { convertMetafileToDataUrl, convertMetafileToSvg } = await import('./index');

		const buf = compressedTextureEmf();
		const baselineSvg = await convertMetafileToSvg(buf, { exactRasterOps: false, idPrefix: 'tex-' });
		expect(baselineSvg).toMatch(/^<svg /);
		expect(loadNodeCanvasSpy).not.toHaveBeenCalled();

		// Race software-path texture pre-decoding against a concurrent @napi-rs/canvas load.
		const [textures, racedSvg, png] = await Promise.all([
			preDecodeEmfPlusTextures(new DataView(buf)),
			convertMetafileToSvg(buf, { exactRasterOps: false, idPrefix: 'tex-' }),
			convertMetafileToDataUrl(ellipseEmf()),
			ensureNodeCanvasModule(),
		]);

		expect(textures.size).toBe(1);
		expect(racedSvg).toBe(baselineSvg);
		expect(png).toMatch(/^data:image\/png;base64,iVBORw0KGgo/);
		expect(loadNodeCanvasSpy).toHaveBeenCalledTimes(1);
	});

	it('keeps deferred SVG image decoding intact when @napi-rs/canvas loads mid-decode', async () => {
		const predecode = await import('./emf-plus-image-predecode');
		const helpers = await import('./emf-canvas-helpers');
		const { convertMetafileToSvg } = await import('./index');

		// Force the arithmetic-JPEG fixture through processDeferredImagesSvg's decodeDeferredImageBytes path.
		const preDecodeSpy = vi.spyOn(predecode, 'preDecodeEmfPlusImages').mockResolvedValue(new Map());
		const origDecode = helpers.decodeDeferredImageBytes;
		const decodeSpy = vi.spyOn(helpers, 'decodeDeferredImageBytes').mockImplementation(async (...args) => {
			// Decode while still on the software path (returns a plain RGBA object), then resolve
			// @napi-rs/canvas before returning so the caller observes a flipped backend.
			const decoded = await origDecode(...args);
			await helpers.ensureNodeCanvasModule();
			return decoded;
		});
		try {
			const svg = await convertMetafileToSvg(arithJpegEmf(), { exactRasterOps: false });
			expect(svg).toMatch(/^<svg /);
			expect(svg).toContain('<image ');
			expect(svg).toContain('href="data:image/png;base64,');
			expect(decodeSpy).toHaveBeenCalled();
			expect(helpers.isNodeCanvasBackendReady()).toBe(true);
		} finally {
			preDecodeSpy.mockRestore();
			decodeSpy.mockRestore();
		}
	});
});
