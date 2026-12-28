import { describe, expect, it } from 'vitest';

import { hasClipRecords, hasWmfClipRecords } from './drawing-poll';
import { emf, plus, plusHeader, plusRecord, record, rectangle, VERSION } from './work-limits.fixture-helper';

const clips = (...records: Buffer[]): boolean => hasClipRecords(new DataView(emf(...records)));
const image = (kind: number, split: boolean): number[] => plusRecord(0x4008, split ? 0x8500 : 0x500, [...(split ? [400] : []), VERSION, kind, 0, 0]);

describe('the records that keep a drawing from being read back', () => {
	it.each([26, 28, 29, 30, 67, 75])('include EMF clip record %d, wherever it is', (type) => {
		expect(clips(rectangle(0, 0, 9, 9), record(type, 1, 1, 5, 5))).toBe(true);
	});

	it('include the EMF+ clip records, also after others in one comment', () => {
		for (const type of [0x4032, 0x4033, 0x4034, 0x4035, 0x403a]) {
			expect(clips(plus(plusHeader, plusRecord(type, 0, [0, 0, 0, 0])))).toBe(true);
		}
	});

	it('include an EMF+ picture that is a metafile, but no bitmap', () => {
		expect([image(2, false), image(2, true), image(1, false), image(1, true)].map((r) => clips(plus(plusHeader, r)))).toEqual([true, true, false, false]);
	});

	it('do not include drawing, a reset clip or other comments', () => {
		expect(clips(rectangle(0, 0, 9, 9), record(70, 8, 1, 2), plus(plusHeader, plusRecord(0x4031, 0, [])))).toBe(false);
	});

	it('include the WMF clip records, and regions, which clip when selected', () => {
		const wmf = (...types: number[]): DataView => {
			const words = new Uint16Array(9 + types.length * 5);
			types.forEach((type, i) => words.set([5, 0, type, 1, 1], 9 + i * 5));
			return new DataView(words.buffer);
		};
		for (const type of [0x0220, 0x0415, 0x0416, 0x012c, 0x06ff]) {
			expect(hasWmfClipRecords(wmf(0x041b, type), 18)).toBe(true);
		}
		expect(hasWmfClipRecords(wmf(0x041b, 0x0418), 18)).toBe(false);
	});

	it('end at a record of no size', () => {
		expect(hasClipRecords(new DataView(new ArrayBuffer(64)))).toBe(false);
		expect(hasWmfClipRecords(new DataView(new ArrayBuffer(64)), 0)).toBe(false);
	});
});
