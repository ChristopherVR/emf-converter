/** Builds small EMF files record by record, for the work limit tests. */
import { deflateSync } from 'node:zlib';

export type Points = Array<[number, number]>;

export const SIZE = 1500;

/** One EMF record of 32-bit fields. */
export function record(type: number, ...fields: number[]): Buffer {
	const b = Buffer.alloc(8 + fields.length * 4);
	b.writeUInt32LE(type, 0);
	b.writeUInt32LE(b.length, 4);
	fields.forEach((f, i) => b.writeInt32LE(f | 0, 8 + i * 4));
	return b;
}

export function emf(...records: Buffer[]): ArrayBuffer {
	const body = Buffer.concat([...records, record(14, 0, 16, 20)]);
	const header = record(
		1, 0, 0, SIZE - 1, SIZE - 1, 0, 0, SIZE * 10, SIZE * 10, 0x464d4520, 0x10000, 100 + body.length, records.length + 2, 9, 0, 0, 0, 1000, 1000, 100, 100, 0, 0, 0,
	);
	return new Uint8Array(Buffer.concat([header, body])).buffer;
}

export const float = (v: number): number => {
	const b = Buffer.alloc(4);
	b.writeFloatLE(v);
	return b.readInt32LE();
};

/** `n` pseudo-random points in a square of `size` units, joined to a tangle that crosses itself everywhere. */
export function tangle(n: number, size: number): Points {
	let seed = 7;
	const next = () => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >> 8) % size;
	return Array.from({ length: n }, () => [next(), next()]);
}

export const polygon16 = (points: Points): Buffer => record(86, 0, 0, SIZE, SIZE, points.length, ...points.map(([x, y]) => (x & 0xffff) | (y << 16)));
export const hatchBrush = [record(39, 2, 2, 0xff, 3), record(37, 2)];
export const pen = (style: number): Buffer[] => [record(38, 1, style, 1, 0, 0), record(37, 1)];
export const rop2 = (mode: number): Buffer => record(20, mode);
export const rectangle = (l: number, t: number, r: number, b: number): Buffer => record(43, l, t, r, b);

/** One comment record of EMF+ records, given as 32-bit fields. */
export function plus(...records: number[][]): Buffer {
	const fields = records.flat();
	return record(70, 4 + fields.length * 4, 0x2b464d45, ...fields);
}
export const plusRecord = (type: number, flags: number, data: number[]): number[] => [(flags << 16) | type, 12 + data.length * 4, data.length * 4, ...data];
export const VERSION = 0xdbc01002;
export const plusHeader = plusRecord(0x4001, 1, [VERSION, 0, 96, 96]);

/** A blank 1-bit PNG: a few hundred bytes for any size. */
export function png(width: number, height: number): Buffer {
	const chunk = (type: string, data: Buffer) => {
		const b = Buffer.alloc(12 + data.length);
		b.writeUInt32BE(data.length, 0);
		b.write(type, 4, 'latin1');
		data.copy(b, 8);
		b.writeUInt32BE(crc32(b.subarray(4, 8 + data.length)), 8 + data.length);
		return b;
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header[8] = 1;
	const pixels = deflateSync(Buffer.alloc((1 + Math.ceil(width / 8)) * height), { level: 9 });
	return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', pixels), chunk('IEND', Buffer.alloc(0))]);
}

export function crc32(data: Uint8Array): number {
	let c = 0xffffffff;
	for (const byte of data) {
		c ^= byte;
		for (let k = 0; k < 8; k++) {
			c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
		}
	}
	return (c ^ 0xffffffff) >>> 0;
}

export function words(bytes: Buffer): number[] {
	const padded = Buffer.alloc(Math.ceil(bytes.length / 4) * 4);
	bytes.copy(padded);
	return Array.from({ length: padded.length / 4 }, (_, i) => padded.readInt32LE(i * 4));
}
export const plusImage = (id: number, image: Buffer): number[] => plusRecord(0x4008, 0x500 | id, [VERSION, 1, 0, 0, 0, 0, 1, ...words(image)]);
export const plusTexture = (id: number, image: Buffer): number[] => plusRecord(0x4008, 0x100 | id, [VERSION, 2, 0, 4, VERSION, 1, 0, 0, 0, 0, 1, ...words(image)]);
export const drawImage = (id: number, side: number): number[] =>
	plusRecord(0x401a, id, [0, 2, 0, 0, float(side), float(side), 0, 0, float(100), float(100)]);
