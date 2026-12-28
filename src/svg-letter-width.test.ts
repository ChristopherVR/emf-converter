import { expect, it } from 'vitest';
import { convertMetafileToSvgTree } from './index';
import type { SvgNode } from './svg-tree';

/** An EMF with one text in Arial of the given LOGFONT width, with the advances GDI recorded for it. */
function emf(letterWidth: number, text: string, dx: number[]): ArrayBuffer {
	const font = 12 + 92 + 228;
	const chars = Math.ceil((text.length * 2) / 4) * 4;
	const run = 76 + chars + text.length * 4;
	const sizes = [88, font, 12, run, 20];
	const view = new DataView(new ArrayBuffer(sizes.reduce((sum, size) => sum + size, 0)));
	const u32 = (at: number, ...values: number[]) => values.forEach((value, i) => view.setInt32(at + i * 4, value, true));
	u32(0, 1, 88, 0, 0, 399, 99, 0, 0, 10_583, 2646, 0x464d4520, 0x10000, view.byteLength, 5, 2, 0, 0, 0, 1920, 1080, 508, 286);
	let at = 88;
	u32(at, 82, font, 1, -40, letterWidth, 0, 0, 400);
	[...'Arial'].forEach((c, i) => view.setUint16(at + 40 + i * 2, c.charCodeAt(0), true));
	at += font;
	u32(at, 37, 12, 1);
	at += 12;
	u32(at, 84, run, 0, 0, 399, 99, 1, 0, 0, 10, 20, text.length, 76, 0, 0, 0, 0, 0, 76 + chars);
	[...text].forEach((c, i) => view.setUint16(at + 76 + i * 2, c.charCodeAt(0), true));
	u32(at + 76 + chars, ...dx);
	at += run;
	u32(at, 14, 20, 0, 16, 20);
	return view.buffer as ArrayBuffer;
}

const texts = async (width: number, text = 'KC11', dx = [19, 21, 16, 16]) => {
	const found: SvgNode[] = [];
	const visit = (node: SvgNode) => {
		if (node.tag === 'text') found.push(node);
		node.children?.forEach(visit);
	};
	visit((await convertMetafileToSvgTree(emf(width, text, dx)))!);
	return found;
};

it('condenses the letters of a font with a width of its own to the advances GDI recorded', async () => {
	const [run, ...rest] = await texts(12);
	expect(rest).toHaveLength(0);
	expect(run).toMatchObject({ text: 'KC11', attrs: { textLength: '72', lengthAdjust: 'spacingAndGlyphs' } });
});

it('leaves the wider spaces of justified text between the words', async () => {
	const runs = await texts(12, 'KC 11', [19, 21, 80, 16, 16]);
	expect(runs.map(({ text, attrs }) => [text, attrs.textLength])).toEqual([['KC', '40'], ['11', '32']]);
	expect(Number(runs[1].attrs.x) - Number(runs[0].attrs.x)).toBe(120);
});

it('condenses single letters where a program put space between them', async () => {
	const runs = await texts(12, 'KC11', [49, 51, 46, 46]);
	expect(runs.map(({ text }) => text)).toEqual(['K', 'C', '1', '1']);
	expect(runs.every(({ attrs }) => attrs.textLength === undefined)).toBe(true);
	const matrices = runs.map(({ attrs }) => /matrix\(([^)]+)\)/.exec(String(attrs.transform))![1].split(' ').map(Number));
	for (const [a] of matrices) expect(a / matrices[0][3]).toBeCloseTo(12 / (0.45 * 40), 3);
	expect(matrices.map(([, , , , e]) => e - matrices[0][4])).toEqual([0, 49, 100, 146]);
});

it('widens the letters of a font that is wider than normal', async () => {
	const [run, ...rest] = await texts(30, 'KC11', [44, 48, 37, 37]);
	expect(rest).toHaveLength(0);
	expect(run.attrs.textLength).toBe('166');
});

it('leaves letters of a normal width as they are, with space between them or not', async () => {
	for (const extra of [0, 5, 20]) {
		const runs = await texts(18, 'KC11', [27, 29, 22, 22].map((dx) => dx + extra));
		expect(runs.map(({ text }) => text)).toEqual(['K', 'C', '1', '1']);
		expect(runs.every(({ attrs }) => attrs.textLength === undefined && attrs.transform === undefined)).toBe(true);
	}
});

it('places the letters of an ordinary font one by one', async () => {
	const runs = await texts(0);
	expect(runs.map(({ text }) => text)).toEqual(['K', 'C', '1', '1']);
	expect(runs.every(({ attrs }) => attrs.textLength === undefined)).toBe(true);
});
