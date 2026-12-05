/**
 * An EMF+ DrawString whose text has a line made only of spaces, laid out by
 * the GDI font engine (font files supplied). The line breaker once never moved
 * past such a line: it pushed the same entry until the array overflowed (about
 * 3.5 GB of heap and 4 s for one record), which neither `timeoutMs` nor
 * `maxRecords` could stop. The guards below turn a regression into a failing
 * assertion instead of an out-of-memory crash of the test worker.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildTestFont } from './__fixtures__/test-font';
import { ensureNodeCanvasModule } from './emf-canvas-helpers';
import { convertMetafileToDataUrl } from './emf-converter';
import { layoutPlusLines } from './emf-plus-text-image-handlers';
import { decodePng } from './png-decoder';

/** The replay of one tiny picture takes milliseconds; the old loop ran for seconds. */
const BUDGET_MS = 2000;

const BLANK_TEXTS = [' ', '   ', 'Il\r\n \r\nIl', 'Il\n  ', '  \n  ', ' \r\n'];

beforeAll(async () => {
	await ensureNodeCanvasModule();
});

const originalPush = Array.prototype.push;
afterEach(() => {
	Array.prototype.push = originalPush;
});

/**
 * Makes `Array.prototype.push` throw once `ms` have passed, so a loop that
 * keeps growing an array fails fast instead of exhausting the heap.
 * `afterEach` restores it.
 */
function pushDeadline(ms: number): void {
	const deadline = performance.now() + ms;
	Array.prototype.push = function guardedPush(this: unknown[], ...items: unknown[]): number {
		if (performance.now() > deadline) {
			Array.prototype.push = originalPush;
			throw new Error(`array growth past the ${ms} ms budget`);
		}
		return originalPush.apply(this, items);
	};
}

/** Little-endian fields: [bytes per field, value] pairs ('f' is a float32), then `tail`. */
function fields(values: Array<[2 | 4 | 'f', number]>, tail: Uint8Array = new Uint8Array()): Uint8Array {
	const size = values.reduce((total, [kind]) => total + (kind === 2 ? 2 : 4), 0);
	const bytes = new Uint8Array(size + tail.length);
	const view = new DataView(bytes.buffer);
	let offset = 0;
	for (const [kind, value] of values) {
		if (kind === 2) view.setUint16(offset, value, true);
		else if (kind === 'f') view.setFloat32(offset, value, true);
		else view.setUint32(offset, value >>> 0, true);
		offset += kind === 2 ? 2 : 4;
	}
	bytes.set(tail, size);
	return bytes;
}

/** UTF-16LE text padded to four bytes. */
function utf16(text: string): Uint8Array {
	const bytes = new Uint8Array(Math.ceil(text.length / 2) * 4);
	for (let index = 0; index < text.length; index++) bytes[index * 2] = text.charCodeAt(index);
	return bytes;
}

function concat(...parts: Uint8Array[]): Uint8Array {
	const bytes = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		bytes.set(part, offset);
		offset += part.length;
	}
	return bytes;
}

/** An EMF+ record of `type`, with its 12-byte header. */
function plusRecord(type: number, flags: number, data: Uint8Array): Uint8Array {
	return fields([[2, type], [2, flags], [4, 12 + data.length], [4, data.length]], data);
}

/**
 * An EMF whose only drawing is one EMF+ DrawString of `text` in black 16 px
 * "Test Sans" (the synthetic fixture font), in a 100 x 60 layout rectangle at
 * (10, 10) of a 120 x 80 pixel picture.
 */
function emfPlusText(text: string): ArrayBuffer {
	const family = 'Test Sans';
	const plus = concat(
		plusRecord(0x4001, 0, fields([[4, 0xdbc01002], [4, 1], [4, 96], [4, 96]])),
		plusRecord(0x4008, 0x0600, fields([[4, 0xdbc01002], ['f', 16], [4, 2], [4, 0], [4, 0], [4, family.length]], utf16(family))),
		plusRecord(0x401c, 0x8000, fields([[4, 0xff000000], [4, 1], [4, text.length], ['f', 10], ['f', 10], ['f', 100], ['f', 60]], utf16(text))),
		plusRecord(0x4002, 0, new Uint8Array()),
	);
	const comment = fields([[4, 70], [4, 16 + plus.length], [4, 4 + plus.length], [4, 0x2b464d45]], plus);
	const eof = fields([[4, 14], [4, 20], [4, 0], [4, 16], [4, 20]]);
	const header = new Uint8Array(88);
	const view = new DataView(header.buffer);
	for (const [offset, value] of [
		[0, 1], [4, 88], [16, 119], [20, 79], [32, 3175], [36, 2117],
		[40, 0x464d4520], [44, 0x10000], [48, 88 + comment.length + eof.length], [52, 3],
		[72, 1920], [76, 1080], [80, 508], [84, 286],
	] as const) view.setUint32(offset, value, true);
	view.setUint16(56, 1, true);
	return concat(header, comment, eof).buffer as ArrayBuffer;
}

/** Replays `text` with the fixture font under the push deadline; the RGBA pixels and the elapsed time. */
async function replay(text: string): Promise<{ data: Uint8Array; elapsed: number }> {
	const fonts = [buildTestFont()];
	const started = performance.now();
	pushDeadline(BUDGET_MS);
	let url: string | null;
	try {
		url = await convertMetafileToDataUrl(emfPlusText(text), { fonts });
	} finally {
		Array.prototype.push = originalPush;
	}
	const elapsed = performance.now() - started;
	expect(url, JSON.stringify(text)).toBeTruthy();
	const png = await decodePng(Buffer.from(url!.slice(url!.indexOf(',') + 1), 'base64'));
	expect(png).not.toBeNull();
	return { data: png!.data, elapsed };
}

/** The number of dark (inked) pixels. */
function ink(data: Uint8Array): number {
	let n = 0;
	for (let i = 0; i < data.length; i += 4) if (data[i + 3]! > 128 && data[i]! < 128) n++;
	return n;
}

describe('layoutPlusLines() with lines of spaces only', () => {
	const codes = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
	/** Lays `s` out with a bounded number of reads of its codes, so a loop that makes no progress fails. */
	const lines = (s: string, available: number) => {
		let reads = 0;
		const guarded = new Proxy(codes(s), {
			get(target, key, receiver) {
				if (typeof key === 'string' && /^\d+$/.test(key) && ++reads > 10_000) throw new Error('no progress');
				return Reflect.get(target, key, receiver) as unknown;
			},
		});
		return layoutPlusLines(guarded, codes(s).map(() => 10), available).map((l) => s.slice(l.start, l.end));
	};

	it('lays a line of spaces out as one empty line and moves on', () => {
		for (const available of [Infinity, 50, 5]) {
			expect(lines(' ', available)).toEqual(['']);
			expect(lines('   ', available)).toEqual(['']);
			expect(lines('  \n  ', available)).toEqual(['', '']);
		}
		expect(lines('AB\r\n \r\nCD', Infinity)).toEqual(['AB', '', 'CD']);
		expect(lines('AB\n  ', Infinity)).toEqual(['AB', '']);
		expect(lines(' \r\n', Infinity)).toEqual(['', '']);
	});

	it('keeps leading spaces and wraps as before', () => {
		expect(lines('  AB', Infinity)).toEqual(['  AB']);
		expect(lines('AB CD   EF', 50)).toEqual(['AB CD', 'EF']);
		expect(lines('ABCDEFG', 30)).toEqual(['ABC', 'DEF', 'G']);
		expect(lines('AB\r\n\r\nCD', Infinity)).toEqual(['AB', '', 'CD']);
	});
});

describe('EMF+ DrawString with a line of spaces and font files', () => {
	it('replays within the time budget', async () => {
		for (const text of BLANK_TEXTS) {
			const { elapsed } = await replay(text);
			expect(elapsed, JSON.stringify(text)).toBeLessThan(BUDGET_MS);
		}
	});

	it('draws nothing for a text of spaces', async () => {
		expect(ink((await replay(' ')).data)).toBe(0);
		expect(ink((await replay('   ')).data)).toBe(0);
	});

	it('lays a line of spaces out like an empty line and still draws the other lines', async () => {
		const single = ink((await replay('Il')).data);
		expect(single).toBeGreaterThan(0);
		const blankMiddle = await replay('Il\r\n \r\nIl');
		const emptyMiddle = await replay('Il\r\n\r\nIl');
		expect(ink(blankMiddle.data)).toBeGreaterThan(single);
		expect(Buffer.from(blankMiddle.data).equals(Buffer.from(emptyMiddle.data))).toBe(true);
		const blankLast = await replay('Il\n  ');
		const emptyLast = await replay('Il\n');
		expect(ink(blankLast.data)).toBeGreaterThan(0);
		expect(Buffer.from(blankLast.data).equals(Buffer.from(emptyLast.data))).toBe(true);
	});
});
