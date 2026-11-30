/**
 * Confirms that forcing the Node canvas backend (`setCanvasBackend('node')`)
 * fails instead of silently falling back to the software rasteriser when
 * `@napi-rs/canvas` cannot be imported. `auto` still falls back, as before.
 *
 * This mocks the dynamic `import('@napi-rs/canvas')` to reject, simulating
 * the package being absent; vitest gives each test file its own module
 * registry, so the mock does not leak into `canvas-backend-mode.test.ts`.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@napi-rs/canvas', () => {
	throw new Error("Cannot find module '@napi-rs/canvas' (simulated, not installed)");
});

function load(rel: string): ArrayBuffer {
	const bytes = readFileSync(fileURLToPath(new URL(rel, import.meta.url)));
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

const FIXTURE = './__fixtures__/gdi/rop3-grid-solid.emf';

describe('forced Node canvas backend without @napi-rs/canvas', () => {
	beforeEach(async () => {
		const { setCanvasBackend } = await import('./emf-canvas-helpers');
		setCanvasBackend('auto');
		vi.restoreAllMocks();
	});

	it('returns null and warns instead of using the software rasteriser', async () => {
		const { isNodeCanvasBackendReady, setCanvasBackend } = await import('./emf-canvas-helpers');
		const { convertMetafileToDataUrl } = await import('./index');
		setCanvasBackend('node');
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

		await expect(convertMetafileToDataUrl(load(FIXTURE))).resolves.toBeNull();

		expect(isNodeCanvasBackendReady()).toBe(false);
		expect(warn.mock.calls.some(([message]) => String(message).includes('@napi-rs/canvas'))).toBe(true);
	});

	it('auto still renders a text-free drawing with the software rasteriser', async () => {
		const { convertMetafileToDataUrl } = await import('./index');
		await expect(convertMetafileToDataUrl(load(FIXTURE))).resolves.toMatch(/^data:image\/png;base64,/);
	});
});
