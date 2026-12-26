/**
 * Native grid-fitted DrawString of fixed-pitch faces: "HxiMH" from a point,
 * under SingleBitPerPixelGridFit, AntiAliasGridFit and ClearTypeGridFit, in the
 * default and the typographic format, each in its own EMF+ metafile played
 * back by GDI+ one device pixel per pixel (the destination is the metafile's
 * own `Bounds`, see `generate-drawstring-wrap.ts`). Writes the metafiles and the
 * native PNGs to `src/__fixtures__/gdi/text-drawstring-fixed-pitch.json.gz`.
 *
 * Usage (Windows): bun scripts/gdi-fixtures/generate-drawstring-fixed-pitch.ts
 */
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';

const W = 240;
const H = 100;
const TEXT = 'HxiMH';
const PROCESSES = 4;
interface FixedPitchCase {
	family: string;
	/** FontStyle: 0 regular, 1 bold. */
	style: number;
	/** TextRenderingHint: 1 SingleBitPerPixelGridFit, 3 AntiAliasGridFit, 5 ClearTypeGridFit. */
	hint: number;
	typographic: boolean;
	em: number;
}
const SIZES = [9, 11, 12, 14, 16, 19, 20, 22, 24, 28, 30, 36, 44, 60];
const FACES: Array<[string, number]> = [['Courier New', 0], ['Courier New', 1], ['Consolas', 0]];
const CASES: FixedPitchCase[] = FACES.flatMap(([family, style]) =>
	[1, 3, 5].flatMap((hint) => [false, true].flatMap((typographic) => SIZES.map((em) => ({ family, style, hint, typographic, em })))),
);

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
function metafile({ family, style, hint, typographic, em }: FixedPitchCase): Uint8Array {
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
	const str = new Uint8Array(28 + TEXT.length * 2);
	const sv = new DataView(str.buffer);
	sv.setUint32(0, 0xffff0000, true);
	sv.setUint32(4, typographic ? 1 : 0xffffffff, true);
	sv.setUint32(8, TEXT.length, true);
	[10, 10, 0, 0].forEach((n, i) => sv.setFloat32(12 + i * 4, n, true));
	for (let i = 0; i < TEXT.length; i++) sv.setUint16(28 + i * 2, TEXT.charCodeAt(i), true);
	const formatRecords: Uint8Array[] = [];
	if (typographic) {
		const format = new Uint8Array(60);
		const fields = new DataView(format.buffer);
		fields.setUint32(0, 0xdbc01002, true);
		fields.setUint32(4, 0x6004, true); // GenericTypographic
		fields.setFloat32(44, 1, true);
		fields.setUint32(48, 1, true);
		formatRecords.push(plusRec(0x4008, (7 << 8) | 1, format));
	}
	const plus = concat([
		plusRec(0x4001, 0, header),
		plusRec(0x4009, 0, new Uint8Array([255, 255, 255, 255])), // Clear to white: ClearType needs an opaque destination
		plusRec(0x401f, hint),
		plusRec(0x4008, (6 << 8) | 0, font),
		...formatRecords,
		plusRec(0x401c, 0x8000, str),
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

const dir = mkdtempSync(join(tmpdir(), 'drawstring-fixed-pitch-'));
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
	const out = new URL('../../src/__fixtures__/gdi/text-drawstring-fixed-pitch.json.gz', import.meta.url);
	writeFileSync(out, gzipSync(JSON.stringify({ width: W, height: H, captures })));
	console.log(`${captures.length} captures written`);
} finally {
	rmSync(dir, { recursive: true, force: true });
}
