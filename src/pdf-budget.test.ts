/** `timeoutMs` and `signal` also cover writing the PDF, after the drawing has been read. */
import { describe, expect, it } from 'vitest';

import { BUDGET, Budget } from './abort-budget';
import { convertMetafileToSvgTree } from './emf-converter';
import { convertMetafileToPdf } from './pdf-convert';
import { svgTreeToPdf, type PdfOptions } from './pdf-svg';
import type { SvgNode } from './svg-tree';
import { emf, rectangle } from './work-limits.fixture-helper';

const limited = (budget: Budget): PdfOptions => ({ [BUDGET]: budget }) as PdfOptions;
const svg = (children: SvgNode[]): SvgNode => ({ tag: 'svg', attrs: { width: 100, height: 100 }, children });
const line = (points: number): string => `M0 0${'L10.125 20.25 30.5 40.75'.repeat(points / 2)}`;

describe('a time limit on the PDF', () => {
	it('is looked at while the drawing is written', async () => {
		class Counting extends Budget {
			checks = 0;
			override check(): void {
				this.checks++;
				super.check();
			}
		}
		const file = emf(...Array.from({ length: 200 }, (_, i) => rectangle(i, i, 900, 900)));
		const forTree = new Counting({ timeoutMs: 1e6 });
		await convertMetafileToSvgTree(file, { includeSize: true, [BUDGET]: forTree } as object);
		const forPdf = new Counting({ timeoutMs: 1e6 });
		expect(await convertMetafileToPdf(file, limited(forPdf))).not.toBeNull();
		expect(forPdf.checks).toBeGreaterThan(forTree.checks + 200);
	});

	it.each<[string, SvgNode[]]>([
		['many paths', Array.from({ length: 50_000 }, () => ({ tag: 'path', attrs: { d: line(20), fill: '#336699' } }))],
		['one long path', [{ tag: 'path', attrs: { d: line(1_000_000), fill: '#336699' } }]],
		[
			'a long clip under many drawings',
			[
				{ tag: 'defs', attrs: {}, children: [{ tag: 'clipPath', attrs: { id: 'c' }, children: [{ tag: 'path', attrs: { d: line(4000) } }] }] },
				...Array.from({ length: 2000 }, () => ({
					tag: 'g',
					attrs: { 'clip-path': 'url(#c)' },
					children: [{ tag: 'path', attrs: { d: 'M0 0L9 9 0 9Z', fill: '#336699' } }],
				})),
			],
		],
	])('ends it: %s', async (_, children) => {
		await expect(svgTreeToPdf(svg(children), limited(new Budget({ timeoutMs: 30 })))).rejects.toMatchObject({ name: 'TimeoutError' });
	});

	it('changes nothing in time', async () => {
		const file = emf(rectangle(10, 10, 900, 900), rectangle(50, 60, 700, 300));
		expect(await convertMetafileToPdf(file, { timeoutMs: 60_000, signal: new AbortController().signal })).toEqual(await convertMetafileToPdf(file));
	});
});
