import { checkBudget } from './abort-budget';

// Software widening materializes the pieces. Bound this work independently of
// raster dimensions and the optional conversion timeout, across a whole stroke.
const MAX_DASH_TRANSITIONS = 100_000;

export class DashExpansionLimit extends RangeError {}

export function dashWorkGuard(limit = MAX_DASH_TRANSITIONS): () => void {
	let transitions = 0;
	return () => {
		if (++transitions > limit) {
			throw new DashExpansionLimit('Software stroke exceeds dash expansion limit');
		}
		if (transitions % 256 === 1) {
			checkBudget();
		}
	};
}
