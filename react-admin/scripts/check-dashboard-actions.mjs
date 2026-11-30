// Presentation checks do not replace backend authorization or live role tests.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const read = path => fs.readFileSync(new URL(path, import.meta.url), 'utf8');
const source = read('../src/pages/dashboard/quickActionAccess.ts');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
const sandbox = { exports: {} };
vm.runInNewContext(compiled, sandbox);
const { QUICK_ACTION_GATES: gates, canOpenQuickAction: allowed } = sandbox.exports;
const app = read('../src/App.tsx');
const page = read('../src/pages/dashboard/DashboardPage.tsx');
const section = page.slice(page.indexOf('function useQuickActions('), page.indexOf('// ── Quick-actions panel'));
const links = [...section.matchAll(/href:\s*"([^"]+)"/g)].map(m => m[1]);
assert.ok(links.length > 0, 'quick-action definitions must be found');
for (const href of links) assert.ok(Object.hasOwn(gates, href), `missing gate for ${href}`);
assert.ok(links.includes('/procurement/goods-receipt'));
assert.ok(!links.includes('/procurement/grn'));
const routeFor = href => href === '/production' ? '/production/orders' : href;
for (const [href, perms] of Object.entries(gates)) {
    const route = routeFor(href);
    const marker = `path="${route}"`;
    const start = app.indexOf(marker);
    assert.ok(start >= 0, `route missing for ${href}`);
    const nextRoute = app.indexOf('<Route', start);
    const block = app.slice(start, nextRoute < 0 ? undefined : nextRoute);
    const one = block.match(/<ProtectedRoute\s+permission="([^"]+)"/);
    const any = block.match(/<ProtectedRoute\s+anyOf=\{\[([^\]]+)\]\}/);
    const expected = one ? [one[1]] : any ? [...any[1].matchAll(/"([^"]+)"/g)].map(m => m[1]) : [];
    assert.deepEqual([...perms].sort(), expected.sort(), `route gate mismatch for ${href}`);
}
const as = (...perms) => p => perms.includes(p);
assert.equal(allowed('/reports', as('reports.sales')), false);
assert.equal(allowed('/reports', as('reports.executive')), true);
assert.equal(allowed('/procurement/goods-receipt', as('procurement.view')), true);
assert.equal(allowed('/procurement/goods-receipt', as('inventory.view')), false);
assert.equal(allowed('/approvals', as('payments.approve_international')), true);
assert.equal(allowed('/approvals', as('reports.executive')), false);
assert.equal(allowed('/production/qc', as('production.approve_qc')), true);
assert.equal(allowed('/production/qc', as('production.view')), false);
assert.equal(allowed('/unknown', () => true), false);
for (const href of links) assert.equal(allowed(href, () => true), true, `admin cannot open ${href}`);
assert.match(page, /filter\(action => canOpenQuickAction\(action\.href, can\)\)/);
assert.match(page, /canViewReports=\{canOpenQuickAction\("\/reports", can\)\}/);
console.log(`Dashboard action gates agree with ${Object.keys(gates).length} routes; privileged and restricted access checks passed.`);
