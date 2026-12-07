import { describe, expect, it } from 'vitest';
import { dashWorkGuard } from './dash-work';

describe('software dash work budget', () => {
	it('rejects further work after the allowance is spent', () => {
		const work = dashWorkGuard(2);
		work();
		work();
		expect(work).toThrow(RangeError);
		expect(work).toThrow(RangeError);
		expect(dashWorkGuard(2)).not.toThrow();
	});
});
