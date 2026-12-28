/** A browser does not compute the outline of two clips, so nothing is counted. */
export class EdgeCrossings {
	clear(): void {}
	add(..._edge: number[]): void {}
	estimate(): number {
		return 0;
	}
}
