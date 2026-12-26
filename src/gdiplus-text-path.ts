/**
 * Large smoothed GDI+ text drawn as a filled path.
 *
 * Under AntiAlias and AntiAliasGridFit, GDI+ stops using glyph bitmaps once a font is too large and fills the text's
 * outline instead: from that size on, native `DrawString` is pixel-identical to `FillPath` of `GraphicsPath.AddString`
 * under `SmoothingMode.AntiAlias`. ClearType and single-bit text never switch (tried up to 500 px). The outline is unhinted
 * and the whole layout is in font units.
 */
import { layoutPlusLines, STRING_FORMAT_LINE_LIMIT, STRING_FORMAT_NO_CLIP, STRING_FORMAT_NO_WRAP, trimPlusLines } from './emf-plus-text-lines';
import type { EmfPlusPath, EmfPlusStringFormat } from './emf-types';
import type { TtfFont } from './ttf-font';
import type { HintedGlyph } from './ttf-hinting';

/** Widest font bounding box, in whole pixels, that GDI+ still draws from glyph bitmaps. */
const MAX_GLYPH_BOX_WIDTH = 197;
/** Tallest cell (rounded ascent plus rounded descent, in pixels) that GDI+ still draws from glyph bitmaps. */
const MAX_CELL_HEIGHT = 200;

/**
 * Whether GDI+ fills smoothed text of `emPx` device pixels per em as a path. Measured to 1/64 px on 28 faces: the switch
 * is where the `head` bounding box, its left edge rounded down and its right edge up, becomes 198 pixels wide (25 faces)
 * or the cell 201 pixels tall (Consolas, Courier New and Lucida Console, whose boxes are narrow).
 */
export function plusTextIsPath(ttf: Pick<TtfFont, 'unitsPerEm' | 'headXMin' | 'headXMax' | 'winAscent' | 'winDescent'>, emPx: number): boolean {
	const scale = emPx / ttf.unitsPerEm;
	return Math.ceil(ttf.headXMax * scale) - Math.floor(ttf.headXMin * scale) > MAX_GLYPH_BOX_WIDTH ||
		Math.round(ttf.winAscent * scale) + Math.round(ttf.winDescent * scale) > MAX_CELL_HEIGHT;
}

/** StringFormatFlagsNoFitBlackBox: no padding for glyphs that overhang the text's box. */
const STRING_FORMAT_NO_FIT_BLACK_BOX = 0x4;
/** StringFormatFlagsMeasureTrailingSpaces: trailing spaces count when a line is aligned. */
const STRING_FORMAT_MEASURE_TRAILING_SPACES = 0x800;

/** A glyph and its origin (the pen position on the baseline). */
export interface PlacedGlyph {
	glyph: number;
	x: number;
	y: number;
}

/**
 * GDI+'s layout of path text, in font units from the top left of a `width` x `height` layout rectangle (0: unlimited).
 * Read from `GraphicsPath.AddString` coordinates (Arial and Times New Roman, upright and italic, em 80 to 110):
 * - an advance is `round((advance + kerning) * tracking)`; pairs are kerned on a single line too, unlike bitmap text;
 * - lines are one hhea line spacing apart, the first baseline at the design ascent;
 * - the text's height is its lines plus an eighth of an em (none under NoFitBlackBox), and the alignment shifts are the
 *   rounded rectangle less the text, halved toward zero when centred.
 * `clipped` says whether the text is cut at the rectangle: it has several lines or some were dropped.
 */
export function layoutPlusTextPath(
	ttf: TtfFont,
	codes: readonly number[],
	format: EmfPlusStringFormat | undefined,
	width: number,
	height: number,
): { glyphs: PlacedGlyph[]; clipped: boolean } {
	const upem = ttf.unitsPerEm;
	const flags = format?.flags ?? 0;
	const tracking = format?.tracking ?? 1.03;
	const leading = Math.round((format?.leadingMargin ?? 1 / 6) * upem);
	const trailing = Math.round((format?.trailingMargin ?? 1 / 6) * upem);
	const boxWidth = Math.round(width);
	const boxHeight = Math.round(height);
	const glyphs = codes.map((c) => ttf.glyphIndex(c));
	const advances = glyphs.map((g, i) => Math.round((ttf.hMetrics(g).advance + (i + 1 < glyphs.length ? ttf.kerning(g, glyphs[i + 1]) : 0)) * tracking));
	const available = boxWidth > 0 && !(flags & STRING_FORMAT_NO_WRAP) ? boxWidth - leading - trailing : Infinity;
	const lineSpacing = ttf.hheaAscender - ttf.hheaDescender + ttf.hheaLineGap;
	let lines = layoutPlusLines(codes, advances, available);
	let clipped = lines.length > 1;
	if (boxHeight > 0) {
		const visible = flags & STRING_FORMAT_LINE_LIMIT
			? Math.floor((boxHeight - ttf.winAscent - ttf.winDescent) / lineSpacing) + 1
			: Math.floor(boxHeight / lineSpacing - 0.25) + 1;
		if (lines.length > visible) {
			clipped = true;
			lines = trimPlusLines(lines, codes, advances, available, visible, format?.trimming).lines;
		}
	}
	const textHeight = lines.length * lineSpacing + (flags & STRING_FORMAT_NO_FIT_BLACK_BOX ? 0 : Math.round(upem / 8));
	const top = Math.trunc(((format?.lineAlignment ?? 0) / 2) * (boxHeight - textHeight));
	const placed: PlacedGlyph[] = [];
	lines.forEach(({ start, end }, n) => {
		let measuredEnd = end;
		if (flags & STRING_FORMAT_MEASURE_TRAILING_SPACES) while (codes[measuredEnd] === 32) measuredEnd++;
		const lineWidth = advances.slice(start, measuredEnd).reduce((sum, a) => sum + a, leading + trailing);
		let pen = leading + Math.trunc(((format?.alignment ?? 0) / 2) * (boxWidth - lineWidth));
		for (let i = start; i < end; i++) {
			placed.push({ glyph: glyphs[i], x: pen, y: top + ttf.winAscent + n * lineSpacing });
			pen += advances[i];
		}
	});
	return { glyphs: placed, clipped: clipped && boxWidth > 0 && boxHeight > 0 && !(flags & STRING_FORMAT_NO_CLIP) };
}

/**
 * The path GDI+ fills for placed glyphs: each unhinted outline (`GdiRealizedFont.designOutline`) from its origin, `scale` per
 * font unit. Quadratic curves become the equal cubics, as GDI+ stores them.
 */
export function plusTextPath(outlineOf: (glyph: number) => HintedGlyph, placed: readonly PlacedGlyph[], scale: number): EmfPlusPath {
	const points: Array<{ x: number; y: number }> = [];
	const types: number[] = [];
	for (const { glyph, x, y } of placed) {
		const o = outlineOf(glyph);
		const at = (i: number) => ({ x: x + (o.xs[i] / 64) * scale, y: y - (o.ys[i] / 64) * scale });
		const mid = (a: { x: number; y: number }, b: { x: number; y: number }) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
		const add = (type: number, p: { x: number; y: number }) => {
			points.push({ x: Math.fround(p.x), y: Math.fround(p.y) });
			types.push(type);
		};
		let first = 0;
		for (const last of o.endPts) {
			const n = last - first + 1;
			if (n >= 2) {
				const base = first;
				const point = (i: number) => at(base + (i % n));
				const on = (i: number) => o.onCurve[base + (i % n)] !== 0;
				// Start on the curve: at the first on-curve point, or midway between two controls.
				let start = 0;
				while (start < n && !on(start)) start++;
				const allOff = start === n;
				if (allOff) start = 0;
				let current = allOff ? mid(point(n - 1), point(0)) : point(start);
				const origin = current;
				add(0, current);
				for (let i = allOff ? 0 : 1; i < (allOff ? n : n + 1); i++) {
					const p = point(start + i);
					if (on(start + i)) {
						if (i < n) add(1, p);
						current = p;
						continue;
					}
					const closes = i + 1 >= n;
					const end = closes ? origin : on(start + i + 1) ? point(start + i + 1) : mid(p, point(start + i + 1));
					add(3, { x: current.x + (2 / 3) * (p.x - current.x), y: current.y + (2 / 3) * (p.y - current.y) });
					add(3, { x: end.x + (2 / 3) * (p.x - end.x), y: end.y + (2 / 3) * (p.y - end.y) });
					add(3, end);
					current = end;
					if (closes) break;
					if (on(start + i + 1)) i++;
				}
				types[types.length - 1] |= 0x80;
			}
			first = last + 1;
		}
	}
	return { kind: 'plus-path', points, types: Uint8Array.from(types), fillRule: 'evenodd' };
}
