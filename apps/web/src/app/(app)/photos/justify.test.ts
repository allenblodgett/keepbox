import { describe, expect, it } from 'vitest';
import { justify } from './justify';

describe('justified layout', () => {
  it('fills each full row exactly and keeps aspect ratios', () => {
    const { boxes, rows } = justify([1.5, 1, 0.75, 1.5, 1.5, 2, 1], 1000, {
      targetHeight: 200,
      gap: 4,
    });
    for (const row of rows.slice(0, -1)) {
      const inRow = boxes.filter((b) => b.index >= row.first && b.index <= row.last);
      const right = inRow.at(-1)!.left + inRow.at(-1)!.width;
      expect(right).toBeCloseTo(1000, 6);
    }
    expect(boxes[0]!.width / boxes[0]!.height).toBeCloseTo(1.5, 6);
  });

  it('lays out 20 000 items quickly', () => {
    const aspects = Array.from({ length: 20_000 }, (_, i) => [1.5, 0.67, 1, 1.78][i % 4]!);
    const t = performance.now();
    const { boxes, height } = justify(aspects, 1200, { targetHeight: 220, gap: 4 });
    expect(performance.now() - t).toBeLessThan(50);
    expect(boxes).toHaveLength(20_000);
    expect(height).toBeGreaterThan(0);
  });
});
