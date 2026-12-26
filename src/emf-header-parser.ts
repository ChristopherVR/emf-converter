/**
 * EMF and WMF header parsers.
 */

import { EMR_HEADER } from './emf-constants';
import { emfLog, emfWarn } from './emf-logging';
import type { EmfBounds, WmfHeader } from './emf-types';

// ---------------------------------------------------------------------------
// EMF header
// ---------------------------------------------------------------------------

export function parseEmfHeader(
	view: DataView,
): { bounds: EmfBounds; frameW: number; frameH: number } | null {
	emfLog('parseEmfHeader: byteLength =', view.byteLength);
	if (view.byteLength < 88) {
		emfWarn('parseEmfHeader: buffer too small (<88 bytes)');
		return null;
	}
	const recordType = view.getUint32(0, true);
	if (recordType !== EMR_HEADER) {
		emfWarn('parseEmfHeader: first record type is', recordType, '(expected 1 = EMR_HEADER)');
		return null;
	}

	const boundsLeft = view.getInt32(8, true);
	const boundsTop = view.getInt32(12, true);
	const boundsRight = view.getInt32(16, true);
	const boundsBottom = view.getInt32(20, true);

	const frameLeft = view.getInt32(24, true);
	const frameTop = view.getInt32(28, true);
	const frameRight = view.getInt32(32, true);
	const frameBottom = view.getInt32(36, true);

	const frameW = frameRight - frameLeft;
	const frameH = frameBottom - frameTop;

	emfLog(
		`parseEmfHeader: bounds=(${boundsLeft},${boundsTop})→(${boundsRight},${boundsBottom}) [${boundsRight - boundsLeft + 1}×${boundsBottom - boundsTop + 1}]`,
	);
	emfLog(
		`parseEmfHeader: frame=(${frameLeft},${frameTop})→(${frameRight},${frameBottom}) [${frameW}×${frameH}]`,
	);

	return {
		bounds: {
			left: boundsLeft,
			top: boundsTop,
			right: boundsRight,
			bottom: boundsBottom,
		},
		frameW,
		frameH,
	};
}

export function getRenderableEmfBounds(header: {
	bounds: EmfBounds;
	frameW: number;
	frameH: number;
}): EmfBounds | null {
	// MS-EMF Header.Bounds is inclusive-inclusive; replay/surface extents are exclusive.
	// https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-emf/e4a35c41-e8e3-43f9-bc07-a18e99bb866d
	const boundsW = header.bounds.right - header.bounds.left + 1;
	const boundsH = header.bounds.bottom - header.bounds.top + 1;
	if (boundsW > 0 && boundsH > 0) {
		emfLog(`getRenderableEmfBounds: using bounds ${boundsW}×${boundsH}`);
		return { ...header.bounds, right: header.bounds.right + 1, bottom: header.bounds.bottom + 1 };
	}

	if (header.frameW > 0 && header.frameH > 0) {
		emfLog(
			`getRenderableEmfBounds: bounds invalid (${boundsW}×${boundsH}), falling back to frame ${header.frameW}×${header.frameH}`,
		);
		return { left: 0, top: 0, right: header.frameW, bottom: header.frameH };
	}

	emfWarn('getRenderableEmfBounds: no valid bounds or frame, returning null');
	return null;
}

/**
 * The header's picture frame (`rclFrame`, .01 mm) in reference-device pixels:
 * the rectangle `PlayEnhMetaFile` and GDI+ `DrawImage` map onto the
 * destination box, whatever `rclBounds` says. Measured natively, both use
 * `rclFrame / (100 * szlMillimeters) * szlDevice` unrounded, with no
 * inclusive-edge pixel, and ignore `szlMicrometers`.
 *
 * An edge within .01 mm of a whole pixel is put on it. The header cannot
 * record it more finely, and a 399-pixel frame that reads back as 398.99 would
 * otherwise lose its 1:1 pixel grid.
 *
 * `null` when the frame is empty or inverted, or the device size is unusable.
 */
export function getEmfFrameBounds(view: DataView): EmfBounds | null {
	const edge = (frameAt: number, deviceAt: number, mmAt: number): number => {
		const perUnit = view.getInt32(deviceAt, true) / (100 * view.getInt32(mmAt, true));
		const px = view.getInt32(frameAt, true) * perUnit;
		const whole = Math.round(px);
		return Math.abs(px - whole) <= perUnit ? whole : px;
	};
	if ([72, 76, 80, 84].some((at) => view.getInt32(at, true) <= 0)) {
		emfWarn('getEmfFrameBounds: unusable reference device size');
		return null;
	}
	const frame = { left: edge(24, 72, 80), top: edge(28, 76, 84), right: edge(32, 72, 80), bottom: edge(36, 76, 84) };
	if (frame.right <= frame.left || frame.bottom <= frame.top) {
		emfWarn('getEmfFrameBounds: empty or inverted frame');
		return null;
	}
	return frame;
}

// ---------------------------------------------------------------------------
// WMF header
// ---------------------------------------------------------------------------

export function parseWmfHeader(view: DataView): WmfHeader | null {
	if (view.byteLength < 22) {
		return null;
	}

	const magic = view.getUint32(0, true);
	let headerOffset = 0;
	let boundsLeft = 0;
	let boundsTop = 0;
	let boundsRight = 800;
	let boundsBottom = 600;
	let unitsPerInch = 96;

	if (magic === 0x9ac6cdd7) {
		boundsLeft = view.getInt16(6, true);
		boundsTop = view.getInt16(8, true);
		boundsRight = view.getInt16(10, true);
		boundsBottom = view.getInt16(12, true);
		unitsPerInch = view.getUint16(14, true) || 96;
		headerOffset = 22;
		// Some writers (WMFs embedded in EMF+ image objects) pad the 22-byte
		// placeable header with two zero bytes; GDI+ plays such files.
		const isType = (at: number) => [1, 2].includes(view.getUint16(at, true)) && view.getUint16(at + 2, true) === 9;
		if (view.byteLength >= 24 + 18 && !isType(22) && view.getUint16(22, true) === 0 && isType(24)) {
			headerOffset = 24;
		}
	}

	if (headerOffset + 18 > view.byteLength) {
		return null;
	}

	const fileType = view.getUint16(headerOffset, true);
	if (fileType !== 1 && fileType !== 2) {
		return null;
	}

	const headerSize = view.getUint16(headerOffset + 2, true) * 2;
	const maxRecordSize = view.getUint32(headerOffset + 8, true) * 2;

	return {
		headerSize: headerOffset + headerSize,
		maxRecordSize,
		boundsLeft,
		boundsTop,
		boundsRight,
		boundsBottom,
		unitsPerInch,
		placeable: headerOffset > 0,
	};
}
