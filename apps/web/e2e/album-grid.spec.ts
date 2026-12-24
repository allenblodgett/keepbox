import { randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { STORAGE_STATE } from './global-setup';

test.use({ storageState: STORAGE_STATE });

/** Album cards keep to their column, however long and unbroken the name. */
test('long album names wrap inside their cards instead of overlapping', async ({
  page,
  baseURL,
  browserName,
}) => {
  const origin = { origin: new URL(baseURL!).origin };
  const spaces = (await (await page.request.get('/api/v1/spaces')).json()) as {
    id: string;
    kind: string;
  }[];
  const personal = spaces.find((s) => s.kind === 'personal')!.id;
  const tag = `${browserName}-${randomBytes(3).toString('hex')}`;
  const titles = [0, 1, 2].map(
    (i) => `MetArt_2014-07-10_VIDROT-MACY-B-by-ARKISI_085db_high_${tag}_${i}`,
  );
  const ids: string[] = [];
  for (const title of titles) {
    const res = await page.request.post('/api/v1/media/albums', {
      headers: origin,
      data: { spaceId: personal, title },
    });
    expect(res.status()).toBe(201);
    ids.push(((await res.json()) as { id: string }).id);
  }

  try {
    await page.setViewportSize({ width: 1400, height: 900 });
    await page.goto('/photos/albums');
    const cards = page.locator('.card-grid > li').filter({ hasText: tag });
    await expect(cards).toHaveCount(3);
    const boxes = await cards.evaluateAll((els) =>
      els.map((el) => {
        const li = el.getBoundingClientRect();
        const text = el.querySelector('.photo-card-text strong')!.getBoundingClientRect();
        return { left: li.left, right: li.right, textLeft: text.left, textRight: text.right };
      }),
    );
    for (const b of boxes) {
      expect(b.textLeft).toBeGreaterThanOrEqual(b.left - 0.5);
      expect(b.textRight).toBeLessThanOrEqual(b.right + 0.5);
    }
    // Side by side, they don't overlap.
    const sorted = [...boxes].sort((a, b) => a.left - b.left);
    for (let i = 1; i < sorted.length; i++) {
      if (Math.abs(sorted[i]!.left - sorted[i - 1]!.left) > 1)
        expect(sorted[i]!.left).toBeGreaterThanOrEqual(sorted[i - 1]!.right);
    }
    await page.screenshot({ path: test.info().outputPath('albums.png') });
  } finally {
    for (const id of ids)
      await page.request.delete(`/api/v1/media/albums/${id}`, { headers: origin });
  }
});
