/**
 * Justified rows (the Google Photos / Flickr layout): photos keep their
 * aspect ratio, every row fills the width exactly, and rows land near a
 * target height. Linear time, so laying out thousands of items is instant.
 */
export interface Box {
  index: number;
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface JustifiedLayout {
  boxes: Box[];
  rows: { top: number; height: number; first: number; last: number }[];
  height: number;
}

export function justify(
  aspects: number[],
  width: number,
  opts: { targetHeight: number; gap: number; maxHeight?: number },
): JustifiedLayout {
  const { targetHeight, gap } = opts;
  const maxHeight = opts.maxHeight ?? targetHeight * 1.5;
  const boxes: Box[] = [];
  const rows: JustifiedLayout['rows'] = [];
  let top = 0;
  let start = 0;
  while (start < aspects.length) {
    let sum = 0;
    let end = start;
    // Add items until the row, at target height, would overflow the width.
    while (end < aspects.length) {
      sum += aspects[end]!;
      end++;
      if (sum * targetHeight + gap * (end - start - 1) >= width) break;
    }
    const count = end - start;
    const full = sum * targetHeight + gap * (count - 1) >= width;
    // Scale the row to fill the width exactly; the last, short row keeps the target height.
    let height = full ? (width - gap * (count - 1)) / sum : targetHeight;
    height = Math.min(height, maxHeight);
    let left = 0;
    for (let i = start; i < end; i++) {
      const w = i === end - 1 && full ? width - left : aspects[i]! * height;
      boxes.push({ index: i, left, top, width: w, height });
      left += w + gap;
    }
    rows.push({ top, height, first: start, last: end - 1 });
    top += height + gap;
    start = end;
  }
  return { boxes, rows, height: Math.max(0, top - gap) };
}
