import { describe, expect, it } from 'vitest';
import { convertMetafileToSvg, convertMetafileToSvgTree, type SvgNode } from './index';
import { emf, record, rectangle } from './work-limits.fixture-helper';

const create = (handle: number, width: number, style = 0) => record(38, handle, style, width, 0, 0);
const select = (handle: number) => record(37, handle);
const line = (y: number) => [record(27, 5, y), record(54, 115, y)];

function strokes(node: SvgNode): SvgNode[] {
	return node.attrs.stroke && node.attrs.stroke !== 'none' ? [node] : (node.children ?? []).flatMap(strokes);
}

describe('zero-width GDI pens in SVG', () => {
	it.each([false, true])('keeps only a zero-width pen one pixel wide when opted in (raster mirror %s)', async (exactRasterOps) => {
		const input = emf(
			create(1, 0), create(2, 1), create(3, 5), create(4, 0, 5),
			select(1), ...line(10), record(33),
			select(2), ...line(20), select(3), ...line(30), select(4), ...line(40),
			record(34, -1), rectangle(20, 50, 120, 70),
			select(0x80000007), rectangle(20, 80, 120, 100),
		);
		const options = { dpiScale: 1, exactRasterOps, idPrefix: 'pens-' };
		const plain = await convertMetafileToSvg(input, options);
		expect(plain).not.toContain('vector-effect');
		const tree = await convertMetafileToSvgTree(input, { ...options, nonScalingHairlines: true });
		const paths = strokes(tree!);
		expect(paths.map(({ attrs }) => attrs['vector-effect'])).toEqual([
			'non-scaling-stroke', undefined, undefined, 'non-scaling-stroke', undefined,
		]);
		const marked = await convertMetafileToSvg(input, { ...options, nonScalingHairlines: true });
		expect(marked!.replaceAll(' vector-effect="non-scaling-stroke"', '')).toBe(plain);
	});

	it('keeps dash spacing and separates a dashed hairline from the next unit pen', async () => {
		const input = emf(create(1, 0, 1), create(2, 1), record(18, 1), select(1), ...line(20), select(2), ...line(40));
		const tree = await convertMetafileToSvgTree(input, { nonScalingHairlines: true, exactRasterOps: false, dpiScale: 1 });
		const [dashed, plain] = strokes(tree!);
		expect(dashed.attrs['stroke-dasharray']).toBeDefined();
		expect(dashed.attrs['vector-effect']).toBe('non-scaling-stroke');
		expect(plain.attrs['vector-effect']).toBeUndefined();
	});
});
