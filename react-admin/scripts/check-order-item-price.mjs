import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const source = fs.readFileSync(new URL('../src/lib/orderItemPrice.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
const sandbox = { exports: {} };
vm.runInNewContext(compiled, sandbox);
const { exactOrderCurrencyPrice, orderItemPriceDecision, orderItemUnitPricePayload, stagedOrderItemPriceDecision } = sandbox.exports;
const plain = value => JSON.parse(JSON.stringify(value));
const rows = [
    { currency_code: 'KES', regular_price: '10500.00' },
    { currency_code: 'USD', regular_price: '105.00' },
];
assert.equal(exactOrderCurrencyPrice(rows, 'USD'), 105);
assert.equal(exactOrderCurrencyPrice(rows, 'EUR'), null, 'a KES value must never be displayed as EUR');
assert.equal(exactOrderCurrencyPrice([{ currency_code: 'EUR', regular_price: 0 }], 'EUR'), null);
assert.equal(exactOrderCurrencyPrice([{ currency_code: 'EUR', regular_price: 'invalid' }], 'EUR'), null);
assert.deepEqual(plain(orderItemPriceDecision('', null)), { unitPrice: 0, useCataloguePrice: true, pricePending: true });
assert.deepEqual(plain(orderItemPriceDecision('', 105)), { unitPrice: 105, useCataloguePrice: true, pricePending: false });
assert.deepEqual(plain(orderItemPriceDecision('92.50', null)), { unitPrice: 92.5, useCataloguePrice: false, pricePending: false });
assert.deepEqual(plain(orderItemPriceDecision('0', null)), { unitPrice: 0, useCataloguePrice: false, pricePending: false }, 'an intentional zero is not mistaken for an automatic quote');
for (const value of ['-1', 'NaN', 'Infinity']) assert.equal(orderItemPriceDecision(value, null), null);
assert.deepEqual(plain(orderItemUnitPricePayload({ isNew: true, useCataloguePrice: true, unit_price: 0 })), {}, 'server computes an unavailable preview');
assert.deepEqual(plain(orderItemUnitPricePayload({ isNew: true, useCataloguePrice: true, unit_price: 105 })), {}, 'an exact-currency preview is not sent as a manual price');
assert.deepEqual(plain(orderItemUnitPricePayload({ isNew: true, useCataloguePrice: false, unit_price: 92.5 })), { unit_price: 92.5 });
assert.deepEqual(plain(orderItemUnitPricePayload({ id: 1, unit_price: 100 })), { unit_price: 100 }, 'an existing order line keeps its historic price');
assert.deepEqual(plain(stagedOrderItemPriceDecision('', { isNew: true, cataloguePreview: 105 })),
    { unit_price: 105, unitPriceInvalid: false, useCataloguePrice: true, pricePending: false }, 'clearing a staged manual price restores automatic catalogue pricing');
assert.deepEqual(plain(stagedOrderItemPriceDecision('', { isNew: true, cataloguePreview: null })),
    { unit_price: 0, unitPriceInvalid: false, useCataloguePrice: true, pricePending: true }, 'clearing an unquoted price delegates to the server');
assert.deepEqual(plain(stagedOrderItemPriceDecision('0', { isNew: true, cataloguePreview: 105 })),
    { unit_price: 0, unitPriceText: '0', unitPriceInvalid: false, useCataloguePrice: false, pricePending: false }, 'an intentionally typed zero stays manual');
assert.deepEqual(plain(stagedOrderItemPriceDecision('', { isNew: false })),
    { unitPriceText: '', unitPriceInvalid: true }, 'an existing historical line cannot be silently changed to zero by clearing');
assert.deepEqual(plain(stagedOrderItemPriceDecision('-1', { isNew: true })),
    { unitPriceText: '-1', unitPriceInvalid: true }, 'invalid prices cannot be submitted');
console.log('Order item prices use exact-currency previews and delegate automatic conversion to the server.');
