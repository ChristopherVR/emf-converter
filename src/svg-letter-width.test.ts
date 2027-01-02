import { expect, it } from 'vitest';
import { convertMetafileToSvgTree } from './index';
import type { SvgNode } from './svg-tree';

/** An EMF with one text in a font of 40 pixels and the given LOGFONT width, with the advances GDI recorded for it. */
function emf(letterWidth: number, text: string, dx: number[], face: string): ArrayBuffer {
	const font = 12 + 92 + 228;
	const chars = Math.ceil((text.length * 2) / 4) * 4;
	const run = 76 + chars + text.length * 4;
	const sizes = [88, font, 12, run, 20];
	const view = new DataView(new ArrayBuffer(sizes.reduce((sum, size) => sum + size, 0)));
	const u32 = (at: number, ...values: number[]) => values.forEach((value, i) => view.setInt32(at + i * 4, value, true));
	u32(0, 1, 88, 0, 0, 399, 99, 0, 0, 10_583, 2646, 0x464d4520, 0x10000, view.byteLength, 5, 2, 0, 0, 0, 1920, 1080, 508, 286);
	let at = 88;
	u32(at, 82, font, 1, -40, letterWidth, 0, 0, 400);
	[...face].forEach((c, i) => view.setUint16(at + 40 + i * 2, c.charCodeAt(0), true));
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

const elements = async (width: number, text = 'KC11', dx = [19, 21, 16, 16], face = 'Arial', textPositionLists = true) => {
	const found: SvgNode[] = [];
	const visit = (node: SvgNode) => {
		if (node.tag === 'text') found.push(node);
		node.children?.forEach(visit);
	};
	visit((await convertMetafileToSvgTree(emf(width, text, dx, face), { textPositionLists }))!);
	return found;
};

/** The texts, and each letter of an element with a list of places by itself. */
const texts = async (...args: Parameters<typeof elements>) =>
	(await elements(...args)).flatMap((node) => {
		const places = String(node.attrs.x).split(' ');
		if (places.length === 1) return [node];
		expect(places).toHaveLength(node.text!.length);
		return places.map((x, i) => ({ ...node, text: node.text![i], attrs: { ...node.attrs, x } }));
	});

it('writes an element for each letter unless lists of places are asked for', async () => {
	const runs = await elements(0, 'KC11', [19, 21, 16, 16], 'Arial', false);
	expect(runs.map(({ text, attrs }) => [text, attrs.x])).toEqual([['K', '10'], ['C', '29'], ['1', '50'], ['1', '66']]);
});

it('writes letters with places of their own as one element', async () => {
	const [run, ...rest] = await elements(0, 'fi KC', [10, 11, 12, 13, 14]);
	expect(rest).toHaveLength(0);
	expect(run).toMatchObject({ text: 'fi KC', attrs: { x: '10 20 31 43 56', y: '20' } });
});

it.each([
	['Arabic', '\u0633\u0644\u0627\u0645'],
	['Hebrew', '\u05e9\u05dc\u05d5\u05dd'],
	['accents apart from their letters', 'e\u0301a'],
	['half-width voicing marks', '\uff76\uff9e\uff8a\uff9f'],
	['a tab', 'a\tb'],
])('keeps letters that change with their neighbours apart: %s', async (_, text) => {
	const runs = await elements(0, text, [...text].map(() => 20));
	expect(runs.map((node) => node.text)).toEqual([...text]);
});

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
	for (const [a] of matrices) expect(a / matrices[0][3]).toBeCloseTo(12 / (0.441 * 40), 3);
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

/** The horizontal stretch and the place of a letter drawn by itself. */
const placed = ({ text, attrs }: SvgNode) => {
	const [a, , , d, e] = /matrix\(([^)]+)\)/.exec(String(attrs.transform))![1].split(' ').map(Number);
	return { text, scale: a / d, at: e / d };
};

it('draws every letter of a text that goes backwards or lies on top of itself', async () => {
	const text = 'ABC DEF back';
	const dx = [18, -30, 19, 8, -40, 16, 15, 8, 13, 13, 12, 12];
	const letters = (await texts(12, text, dx)).map(placed);
	expect(letters.map((letter) => letter.text).join('')).toBe('ABCDEFback');
	expect(letters[5].at - letters[0].at).toBeCloseTo(18 - 30 + 19 + 8 - 40 + 16, 1);
	expect((await texts(12, 'STACK', [0, 0, 0, 0, 0])).map((node) => node.text).join('')).toBe('STACK');
	// Letters of about the usual width are drawn as they are.
	const usual = await texts(18, 'ABC', [-20, -20, -20]);
	expect(usual.map((node) => [node.text, node.attrs.transform])).toEqual([['A', undefined], ['B', undefined], ['C', undefined]]);
});

it('keeps the accents of letters with space between them', async () => {
	const letters = (await texts(11, 'e\u0301a\u0308', [52, 0, 52, 0])).map(placed);
	expect(letters.map((letter) => letter.text)).toEqual(['e\u0301', 'a\u0308']);
	expect(letters[1].at - letters[0].at).toBeCloseTo(52, 1);
	expect(letters[0].scale).toBeLessThan(0.7);
});

it.each(['MS Sans Serif', 'Small Fonts', 'courier'])('leaves %s alone, a font of bitmaps, which GDI does not condense', async (face) => {
	for (const extra of [0, 30]) {
		const runs = await texts(12, 'KC11', [19, 21, 16, 16].map((dx) => dx + extra), face);
		expect(runs.map(({ text }) => text)).toEqual(['K', 'C', '1', '1']);
		expect(runs.every(({ attrs }) => attrs.textLength === undefined && attrs.transform === undefined)).toBe(true);
	}
});

it.each([
	['Arial', 18, 'I', [11]],
	['Arial', 18, 'WWW', [38, 38, 38]],
	['Arial Narrow', 14, '2026', [18, 18, 18, 18]],
	['Wingdings', 36, 'JKLM', [36, 36, 36, 36]],
	['Gill Sans MT Condensed', 12, 'Total', [13, 13, 9, 13, 7]],
	['Courier New', 24, 'KC11', [24, 24, 24, 24]],
	['Cambria', 25, 'KC11', [25, 23, 22, 22]],
])('leaves %s at its natural width of %i as it is, with space between the letters or not', async (face, width, text, dx) => {
	for (const extra of [0, 4, 14]) {
		const runs = await texts(width, text, dx.map((advance) => advance + extra), face);
		expect(runs.map((node) => node.text)).toEqual([...text]);
		expect(runs.every(({ attrs }) => attrs.textLength === undefined && attrs.transform === undefined)).toBe(true);
	}
});

it('condenses the spaced letters of a font by its own average letter', async () => {
	const [letter] = (await texts(10, 'KC11', [39, 41, 36, 36], 'Arial Narrow')).map(placed);
	expect(letter.scale).toBeCloseTo(10 / (0.362 * 40), 3);
});

it('fits a script that Windows takes from another font to the recorded advances', async () => {
	const [run] = await texts(14, '\u4f60\u597d', [28, 28], 'Arial Narrow');
	expect(run.attrs.textLength).toBe('56');
});
