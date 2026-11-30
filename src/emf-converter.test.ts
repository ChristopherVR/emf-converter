import { describe, it, expect, vi, beforeEach } from 'vitest';

import { canvasGetImageData, createCanvas } from './emf-canvas-helpers';
import { convertMetafileToDataUrl } from './emf-converter';
import { parseEmfHeader, getRenderableEmfBounds, parseWmfHeader } from './emf-header-parser';
import { replayEmfRecordsSteps } from './emf-record-replay';
import { replayWmfRecordsSteps } from './wmf-replay';

// ---------------------------------------------------------------------------
// We cannot rely on a real canvas environment, so we mock the dependencies
// that create canvas and parse headers. This lets us test the orchestration
// logic (option parsing, null-guarding, error handling) without a DOM.
// ---------------------------------------------------------------------------

vi.mock<typeof import('./emf-header-parser')>(import('./emf-header-parser'), () => ({
	parseEmfHeader: vi.fn<(...args: unknown[]) => Generator<void, unknown>>(),
	getRenderableEmfBounds: vi.fn<(...args: unknown[]) => Generator<void, unknown>>(),
	parseWmfHeader: vi.fn<(...args: unknown[]) => Generator<void, unknown>>(),
}));

vi.mock<typeof import('./emf-canvas-helpers')>(import('./emf-canvas-helpers'), () => ({
	createCanvas: vi.fn<(...args: unknown[]) => Generator<void, unknown>>(),
	canvasGetImageData: vi.fn<(...args: unknown[]) => Generator<void, unknown>>(),
	ensureNodeCanvasModule: vi.fn<() => Promise<null>>().mockResolvedValue(null),
	isCanvasBackendAvailable: vi.fn<() => boolean>(() => true),
	decodeDeferredImageBytes: vi.fn<() => Promise<null>>().mockResolvedValue(null),
	DEFAULT_DPI_SCALE: 2,
}));

vi.mock<typeof import('./emf-record-replay')>(import('./emf-record-replay'), () => ({
	replayEmfRecordsSteps: vi.fn<(...args: unknown[]) => Generator<void, unknown>>(),
}));

vi.mock<typeof import('./wmf-replay')>(import('./wmf-replay'), () => ({
	replayWmfRecordsSteps: vi.fn<(...args: unknown[]) => Generator<void, unknown>>(),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeCtxStub() {
	return {
		save: vi.fn<(...args: unknown[]) => Generator<void, unknown>>(),
		restore: vi.fn<(...args: unknown[]) => Generator<void, unknown>>(),
		setTransform: vi.fn<(...args: unknown[]) => Generator<void, unknown>>(),
		drawImage: vi.fn<(...args: unknown[]) => Generator<void, unknown>>(),
	};
}

/** The rendered pixels are read back and PNG-encoded by the bundled encoder. */
function mockReadback(fails?: boolean) {
	const readback = canvasGetImageData as ReturnType<typeof vi.fn>;
	if (fails) {
		readback.mockImplementation(() => {
			throw new Error('readback boom');
		});
	} else {
		readback.mockImplementation((_ctx, _x, _y, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }));
	}
}

const PNG_DATA_URL = /^data:image\/png;base64,iVBORw0KGgo/;

function setupEmfMocks(options?: {
	headerNull?: boolean;
	boundsNull?: boolean;
	canvasNull?: boolean;
	readbackFails?: boolean;
}) {
	const opts = options ?? {};
	const header = opts.headerNull
		? null
		: { rclBounds: { left: 0, top: 0, right: 100, bottom: 100 } };
	(parseEmfHeader as ReturnType<typeof vi.fn>).mockReturnValue(header);

	const bounds = opts.boundsNull ? null : { left: 0, top: 0, right: 100, bottom: 100 };
	(getRenderableEmfBounds as ReturnType<typeof vi.fn>).mockReturnValue(bounds);

	const ctx = makeCtxStub();
	const canvas = opts.canvasNull ? null : { width: 200, height: 200 };
	(createCanvas as ReturnType<typeof vi.fn>).mockReturnValue(canvas ? { canvas, ctx } : null);

	(replayEmfRecordsSteps as ReturnType<typeof vi.fn>).mockImplementation(function* () {
		return [];
	});

	mockReadback(opts.readbackFails);

	return { ctx, canvas };
}

function setupWmfMocks(options?: {
	headerNull?: boolean;
	invalidDims?: boolean;
	canvasNull?: boolean;
	readbackFails?: boolean;
}) {
	const opts = options ?? {};
	// Detection tries the EMF path first, so force it to fail here regardless
	// of what an earlier test left `parseEmfHeader` mocked to return.
	(parseEmfHeader as ReturnType<typeof vi.fn>).mockReturnValue(null);

	const header = opts.headerNull
		? null
		: {
				headerSize: 18,
				maxRecordSize: 100,
				boundsLeft: 0,
				boundsTop: 0,
				boundsRight: opts.invalidDims ? 0 : 200,
				boundsBottom: opts.invalidDims ? 0 : 200,
				unitsPerInch: 96,
			};
	(parseWmfHeader as ReturnType<typeof vi.fn>).mockReturnValue(header);

	const ctx = makeCtxStub();
	const canvas = opts.canvasNull ? null : { width: 200, height: 200 };
	(createCanvas as ReturnType<typeof vi.fn>).mockReturnValue(canvas ? { canvas, ctx } : null);

	(replayWmfRecordsSteps as ReturnType<typeof vi.fn>).mockImplementation(function* () {
		return undefined;
	});

	mockReadback(opts.readbackFails);

	return { ctx, canvas };
}

// ---------------------------------------------------------------------------
// Tests: convertMetafileToDataUrl (EMF-shaped input)
// ---------------------------------------------------------------------------

describe('convertMetafileToDataUrl (EMF path)', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('returns a data URL on success', async () => {
		setupEmfMocks();
		const buf = new ArrayBuffer(100);
		const result = await convertMetafileToDataUrl(buf);
		expect(result).toMatch(PNG_DATA_URL);
	});

	it('returns null when parseEmfHeader returns null', async () => {
		setupEmfMocks({ headerNull: true });
		const result = await convertMetafileToDataUrl(new ArrayBuffer(100));
		expect(result).toBeNull();
	});

	it('returns null when getRenderableEmfBounds returns null', async () => {
		setupEmfMocks({ boundsNull: true });
		const result = await convertMetafileToDataUrl(new ArrayBuffer(100));
		expect(result).toBeNull();
	});

	it('returns null when createCanvas returns null', async () => {
		setupEmfMocks({ canvasNull: true });
		const result = await convertMetafileToDataUrl(new ArrayBuffer(100));
		expect(result).toBeNull();
	});

	it('passes maxWidth and maxHeight to createCanvas', async () => {
		setupEmfMocks();
		await convertMetafileToDataUrl(new ArrayBuffer(100), { maxWidth: 500, maxHeight: 400 });
		expect(createCanvas).toHaveBeenCalledWith(100, 100, 500, 400, 2, undefined);
	});

	it('accepts options object with dpiScale', async () => {
		setupEmfMocks();
		await convertMetafileToDataUrl(new ArrayBuffer(100), {
			dpiScale: 4,
		});
		expect(createCanvas).toHaveBeenCalledWith(100, 100, undefined, undefined, 4, undefined);
	});

	it('accepts options object with maxWidth/maxHeight', async () => {
		setupEmfMocks();
		await convertMetafileToDataUrl(new ArrayBuffer(100), {
			maxWidth: 300,
			maxHeight: 250,
		});
		expect(createCanvas).toHaveBeenCalledWith(100, 100, 300, 250, 2, undefined);
	});

	it('forwards maxCanvasDimension to createCanvas', async () => {
		setupEmfMocks();
		await convertMetafileToDataUrl(new ArrayBuffer(100), {
			maxCanvasDimension: 2048,
		});
		expect(createCanvas).toHaveBeenCalledWith(100, 100, undefined, undefined, 2, 2048);
	});

	it('threads maxRecords and fontFamilyMap into replayEmfRecordsSteps', async () => {
		setupEmfMocks();
		await convertMetafileToDataUrl(new ArrayBuffer(100), {
			maxRecords: 1234,
			fontFamilyMap: { calibri: 'Carlito' },
		});
		expect(replayEmfRecordsSteps).toHaveBeenCalledWith(
			expect.anything(),
			expect.anything(),
			expect.anything(),
			200,
			200,
			2,
			{
				maxRecords: 1234,
				maxRecordsEmfPlus: 1234,
				fontFamilyMap: { calibri: 'Carlito' },
				codePages: { ansi: undefined, oem: undefined },
				textureCache: expect.any(Map),
				imageCache: expect.any(Map),
				// PNG output defaults to Windows-exact rasterisation.
				gdiAntialias: false,
			},
		);
	});

	it('calls ctx.save before replay and ctx.restore after', async () => {
		const { ctx } = setupEmfMocks();
		await convertMetafileToDataUrl(new ArrayBuffer(100));
		expect(ctx.save).toHaveBeenCalled();
		expect(ctx.restore).toHaveBeenCalled();
	});

	it('returns null when the pixels cannot be read back', async () => {
		setupEmfMocks({ readbackFails: true });
		const result = await convertMetafileToDataUrl(new ArrayBuffer(100));
		expect(result).toBeNull();
	});

	it('returns null on thrown exception', async () => {
		(parseEmfHeader as ReturnType<typeof vi.fn>).mockImplementation(() => {
			throw new Error('parse boom');
		});
		const result = await convertMetafileToDataUrl(new ArrayBuffer(100));
		expect(result).toBeNull();
	});

	it('handles small buffer (< 16 bytes) without crashing', async () => {
		setupEmfMocks({ headerNull: true });
		const result = await convertMetafileToDataUrl(new ArrayBuffer(4));
		expect(result).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// Tests: convertMetafileToDataUrl (WMF-shaped input)
// ---------------------------------------------------------------------------

describe('convertMetafileToDataUrl (WMF path)', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('returns a data URL on success', async () => {
		setupWmfMocks();
		const result = await convertMetafileToDataUrl(new ArrayBuffer(100));
		expect(result).toMatch(PNG_DATA_URL);
	});

	it('returns null when parseWmfHeader returns null', async () => {
		setupWmfMocks({ headerNull: true });
		const result = await convertMetafileToDataUrl(new ArrayBuffer(100));
		expect(result).toBeNull();
	});

	it('returns null when dimensions are invalid (zero)', async () => {
		setupWmfMocks({ invalidDims: true });
		const result = await convertMetafileToDataUrl(new ArrayBuffer(100));
		expect(result).toBeNull();
	});

	it('returns null when createCanvas returns null', async () => {
		setupWmfMocks({ canvasNull: true });
		const result = await convertMetafileToDataUrl(new ArrayBuffer(100));
		expect(result).toBeNull();
	});

	it('passes maxWidth, maxHeight, and dpiScale to createCanvas', async () => {
		setupWmfMocks();
		await convertMetafileToDataUrl(new ArrayBuffer(100), { maxWidth: 600, maxHeight: 500, dpiScale: 3 });
		expect(createCanvas).toHaveBeenCalledWith(200, 200, 600, 500, 3, undefined);
	});

	it('calls replayWmfRecordsSteps with correct parameters', async () => {
		setupWmfMocks();
		await convertMetafileToDataUrl(new ArrayBuffer(100));
		expect(replayWmfRecordsSteps).toHaveBeenCalledOnce();
	});

	it('returns null on thrown exception', async () => {
		(parseWmfHeader as ReturnType<typeof vi.fn>).mockImplementation(() => {
			throw new Error('wmf boom');
		});
		const result = await convertMetafileToDataUrl(new ArrayBuffer(100));
		expect(result).toBeNull();
	});

	it('accepts options object', async () => {
		setupWmfMocks();
		await convertMetafileToDataUrl(new ArrayBuffer(100), {
			dpiScale: 1,
			maxWidth: 100,
			maxHeight: 80,
		});
		expect(createCanvas).toHaveBeenCalledWith(200, 200, 100, 80, 1, undefined);
	});
});

// ---------------------------------------------------------------------------
// Tests: format auto-detection
// ---------------------------------------------------------------------------

describe('convertMetafileToDataUrl (format auto-detection)', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('routes EMF-shaped input (parseEmfHeader succeeds) to the EMF replay path', async () => {
		setupEmfMocks();
		const result = await convertMetafileToDataUrl(new ArrayBuffer(100));
		expect(result).toMatch(PNG_DATA_URL);
		expect(replayEmfRecordsSteps).toHaveBeenCalled();
		expect(replayWmfRecordsSteps).not.toHaveBeenCalled();
	});

	it('routes WMF-shaped input (parseEmfHeader fails, parseWmfHeader succeeds) to the WMF replay path', async () => {
		setupWmfMocks();
		const result = await convertMetafileToDataUrl(new ArrayBuffer(100));
		expect(result).toMatch(PNG_DATA_URL);
		expect(replayWmfRecordsSteps).toHaveBeenCalled();
		expect(replayEmfRecordsSteps).not.toHaveBeenCalled();
	});

	it('returns null for garbage bytes that match neither header format', async () => {
		(parseEmfHeader as ReturnType<typeof vi.fn>).mockReturnValue(null);
		(parseWmfHeader as ReturnType<typeof vi.fn>).mockReturnValue(null);
		const result = await convertMetafileToDataUrl(new ArrayBuffer(100));
		expect(result).toBeNull();
		expect(createCanvas).not.toHaveBeenCalled();
	});
});
