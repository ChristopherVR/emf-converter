/**
 * Dependency-free RGBA → PNG encoder, used by the SVG backend to embed raster
 * content (decoded DIBs, exact ROP patches, gradient tiles) as `<image>` data
 * URLs without needing any canvas implementation.
 *
 * Compression uses the platform's `CompressionStream('deflate')` (every
 * modern browser, Web Worker, Deno, Bun, and Node.js >= 18) and falls back to
 * uncompressed ("stored") deflate blocks when it is unavailable, so encoding
 * always succeeds, only the output size differs. Each scanline picks the
 * cheapest of the None/Sub/Up/Paeth filters by the usual minimum
 * sum-of-absolute-differences heuristic.
 *
 * @module png-encoder
 */

import { checkBudget } from './abort-budget';

let crcTable: Uint32Array | null = null;

function crc32(bytes: Uint8Array, start: number, end: number): number {
	if (!crcTable) {
		crcTable = new Uint32Array(256);
		for (let n = 0; n < 256; n++) {
			let c = n;
			for (let k = 0; k < 8; k++) {
				c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
			}
			crcTable[n] = c >>> 0;
		}
	}
	let crc = 0xffffffff;
	for (let i = start; i < end; i++) {
		crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
	let a = 1;
	let b = 0;
	for (let i = 0; i < bytes.length; ) {
		const end = Math.min(bytes.length, i + 5552);
		for (; i < end; i++) {
			a += bytes[i];
			b += a;
		}
		a %= 65521;
		b %= 65521;
	}
	return ((b << 16) | a) >>> 0;
}

/** zlib stream made of stored (uncompressed) deflate blocks. */
function zlibStored(raw: Uint8Array): Uint8Array {
	const blocks = Math.max(1, Math.ceil(raw.length / 65535));
	const out = new Uint8Array(2 + raw.length + blocks * 5 + 4);
	out[0] = 0x78;
	out[1] = 0x01;
	let o = 2;
	for (let b = 0; b < blocks; b++) {
		const start = b * 65535;
		const len = Math.min(65535, raw.length - start);
		out[o++] = b === blocks - 1 ? 1 : 0;
		out[o++] = len & 0xff;
		out[o++] = len >>> 8;
		out[o++] = ~len & 0xff;
		out[o++] = (~len >>> 8) & 0xff;
		out.set(raw.subarray(start, start + len), o);
		o += len;
	}
	const ad = adler32(raw);
	out[o++] = ad >>> 24;
	out[o++] = (ad >>> 16) & 0xff;
	out[o++] = (ad >>> 8) & 0xff;
	out[o++] = ad & 0xff;
	return out;
}

/** Data larger than this is not copied into a `Blob`, which is a little faster. */
const LARGE = 1 << 26;
/** Bytes of it given to the compressor at a time. */
const PART = 1 << 16;

function streamOf(raw: Uint8Array<ArrayBuffer>): ReadableStream<Uint8Array<ArrayBuffer>> {
	if (raw.length <= LARGE) {
		return new Blob([raw]).stream();
	}
	let at = 0;
	return new ReadableStream({
		pull(controller) {
			if (at < raw.length) {
				controller.enqueue(raw.subarray(at, (at += PART)));
			} else {
				controller.close();
			}
		},
	});
}

/** zlib-compresses `raw` (platform CompressionStream, stored blocks when it is missing). */
export async function zlibDeflate(raw: Uint8Array): Promise<Uint8Array> {
	if (typeof CompressionStream === 'function' && typeof Response === 'function') {
		try {
			const stream = streamOf(raw as Uint8Array<ArrayBuffer>).pipeThrough(new CompressionStream('deflate'));
			return new Uint8Array(await new Response(stream).arrayBuffer());
		} catch {
			/* fall through to stored blocks */
		}
	}
	return zlibStored(raw);
}

function paeth(a: number, b: number, c: number): number {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Sum of the filtered bytes read as signed values: the usual filter-choice heuristic. */
function score(line: Uint8Array, stride: number): number {
	let s = 0;
	for (let i = 0; i < stride; i++) {
		const v = line[i];
		s += v < 128 ? v : 256 - v;
	}
	return s;
}

const BYTE_HIGH_BITS = 0x80808080;

function subtractPixel(value: number, predictor: number): number {
	// Set each lane's high bit to prevent borrows between bytes, then restore the high-bit differences.
	const lowBits = (value | BYTE_HIGH_BITS) - (predictor & ~BYTE_HIGH_BITS);
	return lowBits ^ ((value ^ predictor ^ BYTE_HIGH_BITS) & BYTE_HIGH_BITS);
}

/** Sums the magnitudes of the pixel's four signed filter bytes. */
function scorePixel(value: number): number {
	const signs = (value >>> 7) & 0x01010101;
	const absolute = (value ^ (signs * 0xff)) + signs;
	const pairs = (absolute & 0x00ff00ff) + ((absolute >>> 8) & 0x00ff00ff);
	return (pairs & 0xffff) + (pairs >>> 16);
}

/** Filters RGBA scanlines, choosing a filter per row. */
function filterScanlines(input: ArrayLike<number>, width: number, height: number): Uint8Array {
	const data =
		input instanceof Uint8Array || input instanceof Uint8ClampedArray
			? new Uint8Array(input.buffer, input.byteOffset, input.length)
			: Uint8Array.from(input);
	const stride = width * 4;
	const words = data.byteOffset % 4 === 0 ? new Uint32Array(data.buffer, data.byteOffset, width * height) : null;
	const out = new Uint8Array((stride + 1) * height);
	const sub = new Uint8Array(stride);
	const up = new Uint8Array(stride);
	const subPixels = new Uint32Array(sub.buffer);
	const upPixels = new Uint32Array(up.buffer);
	const pae = new Uint8Array(stride);
	for (let y = 0; y < height; y++) {
		if ((y & 63) === 0) {
			checkBudget();
		}
		const row = y * stride;
		const prev = row - stride;
		const o = y * (stride + 1);
		if (words && y > 0) {
			// A row repeating the one above (large flat areas): Up filters it to zeros.
			const w0 = row >> 2;
			const p0 = prev >> 2;
			let same = true;
			for (let k = 0; k < width; k++) {
				if (words[w0 + k] !== words[p0 + k]) {
					same = false;
					break;
				}
			}
			if (same) {
				out[o] = 2;
				continue;
			}
		}
		const none = data.subarray(row, row + stride);
		let noneScore = 0;
		const start = row >> 2;
		if (words) {
			for (let x = 0; x < width; x++) noneScore += scorePixel(words[start + x]);
		} else {
			noneScore = score(none, stride);
		}
		if (noneScore === 0) {
			// An all-zero row (a blank area): filter None is already optimal.
			out.set(none, o + 1);
			continue;
		}
		let subScore = 0;
		let upScore = 0;
		if (words) {
			let left = 0;
			for (let x = 0; x < width; x++) {
				const pixel = words[start + x];
				const delta = subtractPixel(pixel, left);
				subPixels[x] = delta;
				subScore += scorePixel(delta);
				left = pixel;
			}
			if (y > 0) {
				for (let x = 0; x < width; x++) {
					const delta = subtractPixel(words[start + x], words[start - width + x]);
					upPixels[x] = delta;
					upScore += scorePixel(delta);
				}
			} else {
				upScore = noneScore;
			}
		} else {
			for (let i = 0; i < 4 && i < stride; i++) {
				const x = data[row + i];
				sub[i] = x;
				subScore += x < 128 ? x : 256 - x;
			}
			for (let i = 4; i < stride; i++) {
				const v = (data[row + i] - data[row + i - 4]) & 0xff;
				sub[i] = v;
				subScore += v < 128 ? v : 256 - v;
			}
			if (y > 0) {
				for (let i = 0; i < stride; i++) {
					const v = (data[row + i] - data[prev + i]) & 0xff;
					up[i] = v;
					upScore += v < 128 ? v : 256 - v;
				}
			} else {
				upScore = noneScore;
			}
		}
		// Filter codes: 0 None, 1 Sub, 2 Up, 4 Paeth.
		let best: Uint8Array = none;
		let code = 0;
		let bestScore = noneScore;
		if (subScore < bestScore) {
			bestScore = subScore;
			best = sub;
			code = 1;
		}
		if (upScore < bestScore) {
			bestScore = upScore;
			best = up;
			code = 2;
		}
		// Paeth only pays off on busy rows; flat artwork is already near zero.
		if (y > 0 && bestScore > stride >> 3) {
			// With no left neighbor, Paeth predicts the same first pixel as Up.
			pae.set(up.subarray(0, 4));
			let paethScore = 0;
			for (let i = 0; i < 4 && i < stride; i++) {
				const v = up[i];
				paethScore += v < 128 ? v : 256 - v;
			}
			for (let i = 4; i < stride && paethScore < bestScore; i++) {
				const a = data[row + i - 4];
				const b = data[prev + i];
				const c = data[prev + i - 4];
				const v = (data[row + i] - paeth(a, b, c)) & 0xff;
				pae[i] = v;
				paethScore += v < 128 ? v : 256 - v;
			}
			if (paethScore < bestScore) {
				best = pae;
				code = 4;
			}
		}
		out[o] = code;
		out.set(best, o + 1);
	}
	return out;
}

function chunk(type: string, payload: Uint8Array): Uint8Array {
	const out = new Uint8Array(12 + payload.length);
	const dv = new DataView(out.buffer);
	dv.setUint32(0, payload.length);
	for (let i = 0; i < 4; i++) {
		out[4 + i] = type.charCodeAt(i);
	}
	out.set(payload, 8);
	dv.setUint32(8 + payload.length, crc32(out, 4, 8 + payload.length));
	return out;
}

/**
 * Encodes straight (non-premultiplied) RGBA pixels as a PNG file.
 *
 * @param data   - `width * height * 4` bytes, row-major, top-down.
 * @param width  - Image width in pixels (> 0).
 * @param height - Image height in pixels (> 0).
 */
export function encodePng(data: ArrayLike<number>, width: number, height: number): Promise<Uint8Array> {
	// Not in the async part: a time limit that runs out in here has to throw at once. As a rejected
	// promise it would be dropped by the caller, which throws the same error, and stay unhandled.
	return assemblePng(filterScanlines(data, width, height), width, height);
}

async function assemblePng(scanlines: Uint8Array, width: number, height: number): Promise<Uint8Array> {
	const ihdr = new Uint8Array(13);
	const dv = new DataView(ihdr.buffer);
	dv.setUint32(0, width);
	dv.setUint32(4, height);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 6; // colour type: RGBA
	const idat = await zlibDeflate(scanlines);
	const parts = [
		Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
		chunk('IHDR', ihdr),
		chunk('IDAT', idat),
		chunk('IEND', new Uint8Array(0)),
	];
	const total = parts.reduce((n, p) => n + p.length, 0);
	const png = new Uint8Array(total);
	let o = 0;
	for (const p of parts) {
		png.set(p, o);
		o += p.length;
	}
	return png;
}
