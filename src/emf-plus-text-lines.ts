/**
 * Line breaking and trimming of GDI+ DrawString text, shared by the glyph-bitmap and the path layouts.
 */

/** StringFormatFlagsNoWrap: no wrapping at the layout width. */
export const STRING_FORMAT_NO_WRAP = 0x1000;
/** StringFormatFlagsLineLimit: only whole lines inside the layout rectangle are drawn. */
export const STRING_FORMAT_LINE_LIMIT = 0x2000;
/** StringFormatFlagsNoClip: the text is not clipped to the layout rectangle. */
export const STRING_FORMAT_NO_CLIP = 0x4000;

/**
 * Breaks DrawString text into lines, as `[start, end)` code ranges without the trailing spaces: at CR, LF and CRLF,
 * and, where `available` (device pixels) is finite, greedily after spaces, a word longer than a line breaking
 * between characters. The spaces at a wrap are dropped. Measured with single-bit Arial at em 16: the line contents
 * of a 34-character sentence at widths 60 to 180 and of a 14-letter word at widths 40 to 100.
 */
export function layoutPlusLines(codes: readonly number[], advances: readonly number[], available: number): Array<{ start: number; end: number }> {
	const lines: Array<{ start: number; end: number }> = [];
	const trimEnd = (start: number, end: number): number => {
		while (end > start && codes[end - 1] === 32) end--;
		return end;
	};
	const width = (start: number, end: number): number => {
		let w = 0;
		for (let i = start; i < end; i++) w += advances[i];
		return w;
	};
	let p = 0;
	while (p <= codes.length) {
		let e = p;
		while (e < codes.length && codes[e] !== 10 && codes[e] !== 13) e++;
		let pos = p;
		do {
			let end = trimEnd(pos, e);
			if (Number.isFinite(available) && width(pos, end) > available) {
				// The furthest break after a space that fits, else as many characters as fit (at least one).
				let best = -1;
				for (let i = pos + 1; i < e; i++) {
					if (codes[i - 1] === 32 && codes[i] !== 32 && width(pos, trimEnd(pos, i)) <= available) best = i;
				}
				if (best > pos) {
					end = best;
				} else {
					end = pos + 1;
					while (end < e && codes[end] !== 32 && width(pos, end + 1) <= available) end++;
				}
			}
			lines.push({ start: pos, end: trimEnd(pos, end) });
			// A line of spaces only trims to nothing (`end === pos`): it is one empty line, and the rest of the
			// line up to its break is consumed, so every pass moves on. A wrap always ends past `pos`.
			pos = end > pos ? end : e;
			while (pos < e && codes[pos] === 32 && pos > p) pos++;
		} while (pos < e);
		p = e + (codes[e] === 13 && codes[e + 1] === 10 ? 2 : 1);
	}
	return lines;
}

/**
 * Keeps the first `visible` lines. Character trimming (the default) fills the last of them with the rest of the text, broken
 * between characters (measured: "FOX HE" where the untrimmed line holds "FOX"); `trimmed` is that line when it grew.
 */
export function trimPlusLines(
	lines: ReadonlyArray<{ start: number; end: number }>,
	codes: readonly number[],
	advances: readonly number[],
	available: number,
	visible: number,
	trimming: number = 1,
): { lines: Array<{ start: number; end: number }>; trimmed?: { start: number; end: number } } {
	const kept = lines.slice(0, Math.max(0, visible));
	if (kept.length === 0 || trimming !== 1) return { lines: kept };
	const last = kept[kept.length - 1];
	let end = last.start;
	while (end < codes.length && codes[end] !== 10 && codes[end] !== 13) {
		let w = 0;
		for (let i = last.start; i <= end; i++) w += advances[i];
		if (w > available && end > last.start) break;
		end++;
	}
	while (end > last.start && codes[end - 1] === 32) end--;
	const line = { start: last.start, end };
	kept[kept.length - 1] = line;
	return end > last.end ? { lines: kept, trimmed: line } : { lines: kept };
}
