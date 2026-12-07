// PETIT_TEST_ORIGIN=http://127.0.0.1:18470 PETIT_TEST_USER=dev PETIT_TEST_PASSWORD=… PETIT_TEST_KEY=… \
//   CHROME_BIN=… node --test selfhost/browser.test.mjs
// Runs against a disposable instance: logs in, opens a map from the gallery, watches an API edit
// arrive live, draws a stroke that is saved back, and merges a stroke made during an API commit.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { gunzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';

const origin = process.env.PETIT_TEST_ORIGIN;
test('gallery → editor, live remote edits, local saves and merges', {skip: !origin}, async () => {
  const auth = {Authorization: 'Bearer ' + process.env.PETIT_TEST_KEY, 'Content-Type': 'application/json'};
  const api = async (path, body) => (await fetch(origin + path, {method: body ? 'POST' : 'GET', headers: auth, body: body && JSON.stringify(body)})).json();
  const file = JSON.parse(gunzipSync(readFileSync('src/__tests__/fixtures/compat/2.2.1053/hexia-empty.json-min.json.gz')));
  const map = await api('/api/maps', {title: '浏览器测试 ' + Date.now(), file});
  const browser = await chromium.launch({executablePath: process.env.CHROME_BIN || undefined, args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']});
  try {
    const page = await (await browser.newContext({viewport: {width: 1440, height: 900}, locale: 'zh-CN'})).newPage();
    await page.goto(origin + '/');
    await page.fill('[name=username]', process.env.PETIT_TEST_USER);
    await page.fill('[name=password]', process.env.PETIT_TEST_PASSWORD);
    await page.click('button');
    await page.locator('.card', {hasText: map.title}).click();
    const chip = page.locator('#petit-cloud button[aria-expanded]');
    const version = n => chip.getByText('v' + n, {exact: true}).waitFor({timeout: 60000});
    await version(1);
    for (let i = 0; i < 20; i++) {
      const skip = page.getByText(/^(Skip|跳过)$/);
      if (await skip.count()) {await skip.first().click().catch(() => {}); break;}
      await page.waitForTimeout(500);
    }
    const water = (x, y) => [{name: 'paint_terrain', input: {shape: 'rect', x1: x, y1: y, x2: x + 4, y2: y + 4, terrain: 'water', elevation: 0}}];
    assert.equal((await api(`/api/maps/${map.id}/run`, {base: 1, calls: water(60, 40), label: '挖湖'})).revision, 2);
    await version(2);

    await page.waitForTimeout(1500);
    for (let i = 0; i < 3; i++) await page.keyboard.press('Escape');
    for (let i = 0; i < 4 && !(await page.getByText('画笔', {exact: true}).count()); i++) {
      await page.mouse.click(330, 85); // the mountain mode block
      await page.waitForTimeout(1000);
    }
    await page.mouse.move(450, 250); await page.mouse.down(); await page.mouse.move(520, 300, {steps: 10}); await page.mouse.up();
    await version(3);
    assert.equal((await api(`/api/maps/${map.id}/history`))[0].actor, 'browser');

    await page.mouse.move(850, 250); await page.mouse.down(); await page.mouse.move(920, 300, {steps: 10});
    assert.equal((await api(`/api/maps/${map.id}/run`, {base: 3, calls: water(20, 20), label: '挖池塘'})).revision, 4);
    await page.mouse.up();
    await version(5);
    assert.match((await api(`/api/maps/${map.id}/history`))[0].label, /合并/);
  } finally {
    await browser.close();
    await api(`/api/maps/${map.id}/delete`, {});
  }
});
