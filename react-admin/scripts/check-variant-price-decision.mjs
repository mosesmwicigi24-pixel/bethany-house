import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const source = fs.readFileSync(new URL('../src/lib/variantPriceOverride.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
const sandbox = { exports: {} };
vm.runInNewContext(compiled, sandbox);
const { hasProductPrice, hasVariantPriceSale, usesLegacyVariantPrices, variantPriceDecision } = sandbox.exports;
const original = { mode: 'inherit', originalMode: 'inherit', kesText: '', originalKes: 900, hasSale: false, acknowledgeSaleRemoval: false };
const decision = changes => JSON.parse(JSON.stringify(variantPriceDecision({ ...original, ...changes })));

assert.deepEqual(decision({}), {}, 'an unchanged inherited price sends no override');
assert.deepEqual(decision({ mode: 'custom', kesText: '1250.50' }), { decision: { mode: 'custom', kes_price: 1250.5 } });
assert.deepEqual(decision({ mode: 'custom', originalMode: 'custom', originalKes: 1250.5, kesText: '1250.50' }), {}, 'unchanged custom prices do not submit another proposal');
assert.deepEqual(decision({ mode: 'inherit', originalMode: 'custom' }), { decision: { mode: 'inherit' } });
for (const value of ['', ' ', '0', '-1', '1.234', '1e3', 'NaN', '10000000000']) {
    assert.ok(decision({ mode: 'custom', kesText: value }).error, `reject invalid price ${JSON.stringify(value)}`);
}
assert.ok(decision({ mode: 'custom', kesText: '999', hasSale: true }).error, 'a sale needs explicit acknowledgement');
assert.deepEqual(decision({ mode: 'custom', kesText: '999', hasSale: true, acknowledgeSaleRemoval: true }),
    { decision: { mode: 'custom', kes_price: 999, clear_sale: true } });
assert.deepEqual(decision({ mode: 'inherit', originalMode: 'custom', hasSale: true }), { decision: { mode: 'inherit' } }, 'reset inherits rather than clearing product sale');
assert.equal(usesLegacyVariantPrices('inherit', []), true, 'a parentless product keeps legacy variant pricing');
assert.equal(usesLegacyVariantPrices('inherit', [{ regular_price: 0 }]), true, 'zero does not constitute a product price');
assert.equal(usesLegacyVariantPrices('inherit', [{ regular_price: 900 }]), false, 'a priced product uses the explicit override decision');
assert.equal(usesLegacyVariantPrices('custom', []), false, 'an existing custom override cannot be silently edited by the legacy writer');
assert.equal(hasProductPrice([]), false, 'the generator enables starting prices when no parent price exists');
assert.equal(hasProductPrice([{ regular_price: '0.00' }]), false, 'a zero-valued product row does not lock the generator');
assert.equal(hasProductPrice([{ regular_price: '900.00' }]), true, 'a priced product locks the generator to inherited prices');
const productSale = [{ currency_code: 'KES', regular_price: 100, sale_price: 95 }];
const placeholder = [{ currency_code: 'kes', regular_price: '0.00', sale_price: null }];
assert.equal(hasVariantPriceSale(placeholder, productSale, 'inherit'), true, 'zero inherited placeholders expose the product sale acknowledgement');
assert.equal(hasVariantPriceSale(placeholder, productSale, 'custom'), false, 'custom placeholders do not inherit a same-currency product sale');
assert.equal(hasVariantPriceSale([{ currency_code: 'KES', regular_price: 105, sale_price: null }], productSale, 'inherit'), false, 'a usable variant price keeps its own sale state');
const variantEditor = fs.readFileSync(new URL('../src/pages/catalogue/products/ProductFormPage.tsx', import.meta.url), 'utf8');
assert.match(variantEditor, /priceMode === "custom"[\s\S]*?Separate product-wide promotions may still apply\./, 'custom-price form must explain separate product-wide promotions');
console.log('Variant price decisions preserve defaults, validate KES, and require sale acknowledgement.');
