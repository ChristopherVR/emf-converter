/**
 * Real (non-mocked) coverage for the process-wide canvas backend override
 * (`setCanvasBackend`). This file runs in plain Node with the real
 * `@napi-rs/canvas` package installed, like `node-canvas-backend.test.ts`.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
	createCanvas,
	ensureNodeCanvasModule,
	getCanvasBackend,
	isNodeCanvasBackendReady,
	setCanvasBackend,
	usingSoftwareCanvas,
	type CanvasBackend,
} from './emf-canvas-helpers';
import { SoftwareRasterCanvas } from './software-raster';
import { convertMetafileToDataUrl, convertMetafileToSvg } from './index';

/** Load a binary fixture as an ArrayBuffer, copied out of the Buffer's pool. */
function loadFixtureArrayBuffer(rel: string): ArrayBuffer {
	const path = fileURLToPath(new URL(rel, import.meta.url));
	const bytes = readFileSync(path);
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

/** Text-free drawing: the software rasteriser can render it. */
const VECTOR_FIXTURE = './__fixtures__/gdi/rop3-grid-solid.emf';
/** Small real EMF drawing used to prove the Node backend actually renders. */
const NODE_FIXTURE = './__fixtures__/sample-clip-gdi.emf';

describe('canvas backend mode', () => {
	beforeEach(() => {
		vi.restoreAllMocks();
		setCanvasBackend('auto');
	});

	afterEach(() => {
		setCanvasBackend('auto');
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	it('defaults to auto', () => {
		expect(getCanvasBackend()).toBe('auto');
	});

	it('software forces the built-in rasteriser even where a real backend exists', async () => {
		setCanvasBackend('software');
		expect(getCanvasBackend()).toBe('software');
		expect(usingSoftwareCanvas()).toBe(true);

		const made = createCanvas(16, 16);
		expect(made?.canvas).toBeInstanceOf(SoftwareRasterCanvas);

		await expect(convertMetafileToDataUrl(loadFixtureArrayBuffer(VECTOR_FIXTURE))).resolves.toMatch(
			/^data:image\/png;base64,/,
		);
	});

	it('browser fails instead of falling back when no browser canvas exists', async () => {
		setCanvasBackend('browser');
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		expect(usingSoftwareCanvas()).toBe(false);
		expect(createCanvas(8, 8)).toBeNull();

		await expect(convertMetafileToDataUrl(loadFixtureArrayBuffer(VECTOR_FIXTURE))).resolves.toBeNull();
		await expect(convertMetafileToSvg(loadFixtureArrayBuffer(VECTOR_FIXTURE))).resolves.toBeNull();

		const forcedWarnings = warn.mock.calls.filter(([message]) => String(message).includes('[emf-converter]'));
		expect(forcedWarnings).toHaveLength(1);
		expect(String(forcedWarnings[0]?.[0])).toContain('"browser"');
	});

	it('node ignores document and OffscreenCanvas and uses @napi-rs/canvas', async () => {
		setCanvasBackend('node');
		vi.stubGlobal('document', {
			createElement: () => {
				throw new Error('document.createElement must not be used in node mode');
			},
		});
		vi.stubGlobal(
			'OffscreenCanvas',
			class {
				constructor() {
					throw new Error('OffscreenCanvas must not be used in node mode');
				}
			},
		);

		await expect(ensureNodeCanvasModule()).resolves.not.toBeNull();
		await expect(convertMetafileToDataUrl(loadFixtureArrayBuffer(NODE_FIXTURE))).resolves.toMatch(
			/^data:image\/png;base64,/,
		);
		expect(isNodeCanvasBackendReady()).toBe(true);
		expect(usingSoftwareCanvas()).toBe(false);
	});

	it('switching from browser back to auto re-resolves the Node backend', async () => {
		setCanvasBackend('browser');
		await expect(ensureNodeCanvasModule()).resolves.toBeNull();

		setCanvasBackend('auto');
		await expect(ensureNodeCanvasModule()).resolves.not.toBeNull();
		expect(isNodeCanvasBackendReady()).toBe(true);
	});

	it('rejects an unknown mode', () => {
		expect(() => setCanvasBackend('bogus' as CanvasBackend)).toThrow(TypeError);
		expect(getCanvasBackend()).toBe('auto');
	});
});
