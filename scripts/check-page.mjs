import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const axe = createRequire(import.meta.url).resolve('axe-core/axe.min.js');

export async function checkPage(page, label) {
  const original = page.viewportSize();
  for (const width of [320, 390, 1024]) {
    await page.setViewportSize({ width, height: 810 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 1, label + ' overflows by ' + overflow + ' px at width ' + width);
    if (process.env.BFB_SCREENSHOTS && width === 390) {
      await page.screenshot({
        path: 'tmp/' + label + '.png',
        fullPage: true,
        mask: [page.locator('.receipt-code, .receipt-code + p, [role=img], #redeem-code-input')],
      });
    }
  }
  if (original) await page.setViewportSize(original);
  await page.addScriptTag({ path: axe });
  const violations = await page.evaluate(async () => {
    const { violations } = await window.axe.run(document, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
    });
    return violations.map((v) => [v.id, v.nodes.map((n) => n.target)]);
  });
  assert.deepEqual(violations, [], label + ' WCAG findings ' + JSON.stringify(violations));
  console.log('PASS layouts and automated accessibility:', label);
}
