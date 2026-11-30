/**
 * The Node canvas module is skipped entirely in `browser` mode. Switching
 * back to `auto` must retry the import rather than keep the cached skip.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { ensureNodeCanvasModule, setCanvasBackend } from './emf-canvas-helpers';

describe('canvas backend mode cache', () => {
	afterEach(() => {
		setCanvasBackend('auto');
	});

	it('retries the Node backend after a browser-mode skip', async () => {
		setCanvasBackend('browser');
		await expect(ensureNodeCanvasModule()).resolves.toBeNull();

		setCanvasBackend('auto');
		await expect(ensureNodeCanvasModule()).resolves.not.toBeNull();
	});
});
