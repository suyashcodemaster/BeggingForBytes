import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const axe = createRequire(import.meta.url).resolve('axe-core/axe.min.js');

export async function checkSignInRecovery(page, base) {
  await page.goto(base + '/login?error=state_mismatch');
  await page.getByText(/within five minutes/).waitFor();
  await checkPage(page, 'expired-login');
  const provider = page.getByRole('button', { name: 'Continue with GitHub' });
  const endpoint = base + '/api/auth/sign-in/social';
  await page.route(endpoint, (route) => route.fulfill({
    status: 400,
    json: { code: 'test_detail', message: 'test_detail' },
  }), { times: 1 });
  await provider.click();
  await page.getByText(/Check your connection/).waitFor();
  assert.ok(!(await page.locator('main').innerText()).includes('test_detail'));

  // Stand in for the external provider. Back must restore usable controls.
  await page.route(endpoint, (route) => route.fulfill({
    json: { url: base + '/terms', redirect: true },
  }), { times: 1 });
  await provider.click();
  await page.waitForURL(base + '/terms');
  await page.goBack();
  await page.locator('main button:enabled').first().waitFor();
  await page.route(endpoint, (route) => route.abort('internetdisconnected'), { times: 1 });
  await provider.click();
  await page.getByText(/Check your connection/).waitFor();
  assert.equal(await page.locator('main button:disabled').count(), 0);
}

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
