// Real HTTP contract test against the disposable local CI Hub. The client
// functions are imported from the separately checked-out storefront revision.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const storefront = process.env.STOREFRONT_ROOT;
const api = new URL(process.env.NEXT_PUBLIC_HUB_API || 'http://invalid');
if (process.env.CI !== 'true' || !storefront || api.hostname !== '127.0.0.1' || api.port !== '18765') {
  throw new Error('This integration test requires the isolated local CI Hub.');
}
const ts = require(path.join(storefront, 'node_modules/typescript'));
require.extensions['.ts'] = (module, file) => module._compile(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, file);
const { buildOnlineOrder, previewOnlineOrder, submitOnlineOrder } = require(path.join(storefront, 'lib/hub.ts'));

function fixture(action) {
  const result = spawnSync('php', [path.join(__dirname, 'storefront_quote_fixture.php'), action], {
    cwd: path.join(__dirname, '../..'), env: process.env, encoding: 'utf8',
  });
  if (result.status !== 0) throw new Error(`CI fixture ${action} failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

(async () => {
  const p = fixture('create');
  const before = fixture('counts');
  const variantSlug = `${p.slug}--v${p.variant_id}`;
  const variant = { baseSlug: p.slug, variantId: p.variant_id, name: 'CI test collar — 8 inches', price: 1500, prices: { KES: 1500 } };
  const draft = buildOnlineOrder([{ slug: variantSlug, qty: 2 }], {
    currency: 'KES', countryCode: 'KE', firstName: 'CI', lastName: 'Customer', phone: '+254700000001',
    deliveryMethod: 'pickup', paymentMethod: 'cash_on_delivery', resolve: (slug) => slug === variantSlug ? variant : undefined,
  });

  const first = await previewOnlineOrder(draft);
  assert.ok(first, 'the real storefront parser must accept the real Hub quote');
  assert.equal(first.currency, 'KES');
  assert.equal(first.lines[0].effective, 1500);
  assert.deepEqual(fixture('counts'), before, 'preview must not create customer or order');

  fixture('change-price');
  const refused = await submitOnlineOrder(draft, 'ci-stale-quote', first.token);
  assert.deepEqual(refused, { status: 'price_changed' });
  assert.deepEqual(fixture('counts'), before, 'a stale quote must not create customer or order');

  const fresh = await previewOnlineOrder(draft);
  assert.ok(fresh, 'a fresh quote must be readable');
  assert.equal(fresh.lines[0].effective, 1800);
  const placed = await submitOnlineOrder(draft, 'ci-accepted-quote', fresh.token);
  assert.equal(placed.status, 'confirmed');
  assert.equal(placed.currency, fresh.currency);
  assert.equal(placed.total, fresh.total);
  assert.equal(fixture('counts').orders, before.orders + 1);
  process.stdout.write('Real Hub/storefront quote, stale-price rejection and accepted order passed.\n');
})().catch((error) => { console.error(error); process.exitCode = 1; });
