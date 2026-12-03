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

  // Read the real public product contract, then use the actual storefront cart
  // builder and quote/submit functions for a measured, profile-aware garment.
  const garment = fixture('create-profile');
  const productResponse = await fetch(`${api.href.replace(/\/$/, '')}/products/${garment.slug}`, {
    headers: { Accept: 'application/json' },
  });
  assert.equal(productResponse.status, 200);
  const product = (await productResponse.json()).product;
  const profile = product.measurement_profiles.ladies;
  const version = product.measurement_profile_versions.ladies;
  assert.deepEqual(profile, [{ name: 'Bust', unit: 'in', required: true }]);
  assert.match(version, /^[a-f0-9]{64}$/);
  const profileDraft = buildOnlineOrder([{
    slug: garment.slug, qty: 1, measurements: { Bust: '38' },
    measurement_profile: 'ladies', measurement_profile_version: version,
  }], {
    currency: 'KES', countryCode: 'KE', firstName: 'CI', lastName: 'Tailoring', phone: '+254700000002',
    deliveryMethod: 'pickup', paymentMethod: 'cash_on_delivery',
    resolve: (slug) => slug === garment.slug ? { name: 'CI tailored gown', price: 2400, prices: { KES: 2400 } } : undefined,
  });
  const profileBefore = fixture('counts');
  const profileQuote = await previewOnlineOrder(profileDraft);
  assert.ok(profileQuote, 'the real storefront must accept a profile-aware quote');
  assert.equal(profileQuote.lines[0].effective, 2400);
  assert.deepEqual(fixture('counts'), profileBefore, 'profile preview must be read-only');
  const altered = structuredClone(profileDraft);
  altered.items[0].measurements.Bust = '39';
  assert.deepEqual(await submitOnlineOrder(altered, 'ci-profile-altered', profileQuote.token), { status: 'price_changed' });
  assert.deepEqual(fixture('counts'), profileBefore, 'changed measurements must not create an order');
  const profilePlaced = await submitOnlineOrder(profileDraft, 'ci-profile-accepted', profileQuote.token);
  assert.equal(profilePlaced.status, 'confirmed');
  assert.equal(profilePlaced.total, profileQuote.total);
  const stored = fixture('profile-result');
  assert.equal(Number(stored.product_id), garment.product_id);
  assert.deepEqual(stored.snapshot, { profile: 'ladies', version, fields: profile });
  assert.deepEqual(stored.measurements, { Bust: '38', gender: 'ladies' });
  assert.deepEqual(stored.job_measurements, stored.measurements);
  assert.equal(Number(stored.job_order_item_id), Number(stored.order_item_id));
  assert.equal(fixture('counts').orders, profileBefore.orders + 1);
  process.stdout.write('Real Hub/storefront legacy and profile-aware quotes, rejection and saved snapshots passed.\n');
})().catch((error) => { console.error(error); process.exitCode = 1; });
