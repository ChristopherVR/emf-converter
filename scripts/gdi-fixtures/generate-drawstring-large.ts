/**
 * Native smoothed DrawString around and above the size at which GDI+ stops using
 * glyph bitmaps and fills the text's outline instead, under AntiAliasGridFit and
 * AntiAlias: each face at its last bitmap and first path size and well above,
 * then alignment, paragraphs, trimming, world scales, a translucent brush, a
 * half-pixel offset and DrawDriverString. Each case is its own EMF+ metafile
 * played back by GDI+ one device pixel per pixel. Writes the metafiles and the
 * native PNGs to `src/__fixtures__/gdi/text-drawstring-large.json.gz`.
 *
 * Usage (Windows): bun scripts/gdi-fixtures/generate-drawstring-large.ts
 */
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';

const W = 480;
const H = 260;
const PROCESSES = 4;
interface LargeTextCase {
	group: string;
	family: string;
	/** FontStyle: 0 regular, 1 bold, 2 italic. */
	style: number;
	/** TextRenderingHint: 3 AntiAliasGridFit, 4 AntiAlias. */
	hint: number;
	em: number;
	text: string;
	typographic?: boolean;
	/** StringAlignment, and the layout rectangle's size (0 x 0: a point). */
	align?: number;
	rect?: [number, number];
	scale?: number;
	argb?: number;
	halfPixel?: boolean;
	driver?: boolean;
}
/** Family, style and the last whole size drawn from glyph bitmaps. */
const FACES: Array<[string, number, number]> = [
	['Arial', 0, 73], ['Arial', 1, 74], ['Arial', 2, 104], ['Times New Roman', 0, 75], ['Tahoma', 0, 80], ['Courier New', 0, 177],
];
const HINTS = [3, 4];
const CASES: LargeTextCase[] = HINTS.flatMap((hint) => {
	const arial = { family: 'Arial', style: 0, hint };
	const times = { family: 'Times New Roman', style: 0, hint };
	return [
		...FACES.flatMap(([family, style, last]) => [last, last + 1, last + 3, last + 14].map((em) => ({ group: 'faces', family, style, hint, em, text: 'Hag' }))),
		...[80, 97, 120].flatMap((em) => [arial, times].map((f) => ({ ...f, group: 'typographic', em, text: 'Hag', typographic: true }))),
		...[1, 2].flatMap((align) => [80, 97].flatMap((em) => [arial, times].map((f) => ({ ...f, group: 'aligned', em, text: 'Hag', align, rect: [440, 200] as [number, number] })))),
		...[80, 90].flatMap((em) => [arial, times].map((f) => ({ ...f, group: 'paragraph', em, text: 'WAVE hi', rect: [330, 240] as [number, number] }))),
		...[80, 90].flatMap((em) => [arial, times].map((f) => ({ ...f, group: 'newline', em, text: 'Hag\nTo' }))),
		...[[40, 2], [50, 2], [64, 1.5], [160, 0.5]].flatMap(([em, scale]) => [arial, times].map((f) => ({ ...f, group: 'scaled', em, scale, text: 'Hag' }))),
		...[80, 97].flatMap((em) => [arial, times].map((f) => ({ ...f, group: 'translucent', em, argb: 0x8020a040, text: 'Hag' }))),
		...[80, 97].flatMap((em) => [arial, times].map((f) => ({ ...f, group: 'half-pixel', em, halfPixel: true, text: 'Hag' }))),
		...[60, 80, 97].flatMap((em) => [arial, times].map((f) => ({ ...f, group: 'driver', em, driver: true, text: 'Hag' }))),
	];
});

function concat(parts: Uint8Array[]): Uint8Array {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let o = 0;
	for (const p of parts) {
		out.set(p, o);
		o += p.length;
	}
	return out;
}
const pad4 = (b: Uint8Array) => concat([b, new Uint8Array((4 - (b.length % 4)) % 4)]);
function plusRec(type: number, flags: number, data: Uint8Array = new Uint8Array(0)): Uint8Array {
	const d = pad4(data);
	const r = new Uint8Array(12 + d.length);
	const v = new DataView(r.buffer);
	v.setUint16(0, type, true);
	v.setUint16(2, flags, true);
	v.setUint32(4, r.length, true);
	v.setUint32(8, d.length, true);
	r.set(d, 12);
	return r;
}
function floats(...values: number[]): Uint8Array {
	const out = new Uint8Array(values.length * 4);
	values.forEach((n, i) => new DataView(out.buffer).setFloat32(i * 4, n, true));
	return out;
}
function textRecord({ text, driver, rect, align, typographic, argb = 0xff000000 }: LargeTextCase): Uint8Array {
	const units = Array.from(text, (ch) => ch.charCodeAt(0));
	if (driver) {
		const data = new Uint8Array(16 + units.length * 10);
		const v = new DataView(data.buffer);
		[argb, 1, 0, units.length].forEach((n, i) => v.setUint32(i * 4, n, true)); // CmapLookup, no matrix
		units.forEach((u, i) => {
			v.setUint16(16 + i * 2, u, true);
			v.setFloat32(16 + units.length * 2 + i * 8, 20.3 + i * 90, true);
			v.setFloat32(20 + units.length * 2 + i * 8, 120.6, true);
		});
		return plusRec(0x4036, 0x8000, data);
	}
	const data = new Uint8Array(28 + units.length * 2);
	const v = new DataView(data.buffer);
	[argb, typographic || align ? 1 : 0xffffffff, units.length].forEach((n, i) => v.setUint32(i * 4, n >>> 0, true));
	[10, 10, ...(rect ?? [0, 0])].forEach((n, i) => v.setFloat32(12 + i * 4, n, true));
	units.forEach((u, i) => v.setUint16(28 + i * 2, u, true));
	return plusRec(0x401c, 0x8000, data);
}
function metafile(c: LargeTextCase): Uint8Array {
	const { family, style, hint, em, typographic, align = 0, scale, halfPixel } = c;
	const header = new Uint8Array(16);
	const hv = new DataView(header.buffer);
	hv.setUint32(0, 0xdbc01002, true);
	hv.setUint32(4, 1, true); // video display
	hv.setUint32(8, 96, true);
	hv.setUint32(12, 96, true);
	const font = new Uint8Array(24 + family.length * 2);
	const fv = new DataView(font.buffer);
	fv.setUint32(0, 0xdbc01002, true);
	fv.setFloat32(4, em, true);
	fv.setUint32(8, 2, true); // Pixel
	fv.setInt32(12, style, true);
	fv.setUint32(20, family.length, true);
	for (let i = 0; i < family.length; i++) fv.setUint16(24 + i * 2, family.charCodeAt(i), true);
	const setup: Uint8Array[] = [];
	if (typographic || align) {
		// StringFormat: flags, language, alignment, line alignment, digit substitution (2), first tab, hotkey prefix, margins, tracking, trimming.
		const format = new Uint8Array(60);
		const fields = new DataView(format.buffer);
		fields.setUint32(0, 0xdbc01002, true);
		fields.setUint32(4, typographic ? 0x6004 : 0, true);
		fields.setUint32(12, align, true);
		fields.setFloat32(36, typographic ? 0 : 1 / 6, true);
		fields.setFloat32(40, typographic ? 0 : 1 / 6, true);
		fields.setFloat32(44, typographic ? 1 : 1.03, true);
		fields.setUint32(48, typographic ? 0 : 1, true);
		setup.push(plusRec(0x4008, (7 << 8) | 1, format));
	}
	if (scale) setup.push(plusRec(0x402a, 0, floats(scale, 0, 0, scale, 0, 0)));
	if (halfPixel) setup.push(plusRec(0x4022, 4));
	const plus = concat([
		plusRec(0x4001, 0, header),
		plusRec(0x4009, 0, new Uint8Array([255, 255, 255, 255])), // Clear to white
		plusRec(0x401f, hint),
		plusRec(0x4008, (6 << 8) | 0, font),
		...setup,
		textRecord(c),
		plusRec(0x4002, 0),
	]);
	const body = pad4(concat([new Uint8Array([0x45, 0x4d, 0x46, 0x2b]), plus]));
	const comment = new Uint8Array(12 + body.length);
	const cv = new DataView(comment.buffer);
	cv.setUint32(0, 70, true);
	cv.setUint32(4, comment.length, true);
	cv.setUint32(8, body.length, true);
	comment.set(body, 12);
	const eof = new Uint8Array(20);
	const ev = new DataView(eof.buffer);
	[14, 20, 0, 16, 20].forEach((n, i) => ev.setUint32(i * 4, n, true));
	const h = new Uint8Array(108);
	const v = new DataView(h.buffer);
	const frame = [0, 0, Math.round((W / 96) * 2540), Math.round((H / 96) * 2540)];
	[1, 108, 0, 0, W - 1, H - 1, ...frame, 0x464d4520, 0x00010000, 108 + comment.length + eof.length, 3].forEach((n, i) => v.setUint32(i * 4, n >>> 0, true));
	v.setUint16(56, 2, true);
	[1920, 960, 508, 254].forEach((n, i) => v.setInt32(72 + i * 4, n, true));
	[508000, 254000].forEach((n, i) => v.setInt32(100 + i * 4, n, true));
	return concat([h, comment, eof]);
}

const dir = mkdtempSync(join(tmpdir(), 'drawstring-large-'));
const file = (i: number, ext: string) => join(dir, String(i % PROCESSES), `${i}.${ext}`);
try {
	for (let p = 0; p < PROCESSES; p++) mkdirSync(join(dir, String(p)));
	CASES.forEach((c, i) => writeFileSync(file(i, 'emf'), metafile(c)));
	const play = (part: string) => `Add-Type -AssemblyName System.Drawing
Get-ChildItem '${part}\\*.emf' | ForEach-Object {
	$mf = New-Object System.Drawing.Imaging.Metafile($_.FullName)
	$b = $mf.GetMetafileHeader().Bounds
	$bmp = New-Object System.Drawing.Bitmap(${W}, ${H})
	$g = [System.Drawing.Graphics]::FromImage($bmp)
	$g.Clear([System.Drawing.Color]::White)
	$g.DrawImage($mf, $b.X, $b.Y, $b.Width, $b.Height)
	$g.Dispose()
	$bmp.Save(($_.FullName -replace '\\.emf$', '.png'), [System.Drawing.Imaging.ImageFormat]::Png)
	$bmp.Dispose(); $mf.Dispose()
}`;
	await Promise.all(Array.from({ length: PROCESSES }, (_, p) => promisify(execFile)('powershell', ['-NoProfile', '-Command', play(join(dir, String(p)))])));
	const captures = CASES.map((c, i) => ({ ...c, emf: readFileSync(file(i, 'emf')).toString('base64'), png: readFileSync(file(i, 'png')).toString('base64') }));
	const out = new URL('../../src/__fixtures__/gdi/text-drawstring-large.json.gz', import.meta.url);
	writeFileSync(out, gzipSync(JSON.stringify({ width: W, height: H, captures })));
	console.log(`${captures.length} captures written`);
} finally {
	rmSync(dir, { recursive: true, force: true });
}
