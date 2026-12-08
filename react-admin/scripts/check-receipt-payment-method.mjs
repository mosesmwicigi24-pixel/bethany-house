import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

const source = fs.readFileSync(new URL('../src/lib/receiptPaymentMethod.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
const sandbox = { exports: {} };
vm.runInNewContext(compiled, sandbox);
const method = sandbox.exports.receiptPaymentMethod;
for (const [code, label, icon] of [
    ['mpesa_manual', 'M-Pesa (Send Money)', 'phone'],
    ['mpesa', 'M-Pesa', 'phone'],
    ['m_pesa', 'M-Pesa', 'phone'],
    ['card_paystack', 'Card (Paystack)', 'card'],
    ['paystack', 'Paystack', 'card'],
    ['bank_transfer', 'Bank transfer', 'bank'],
    ['inmpaybill', 'I&M Paybill', 'bank'],
    ['cash_on_delivery', 'Cash on delivery', 'cash'],
    ['mukuru', 'Mukuru', 'money'],
    ['wu_moneygram', 'Western Union / MoneyGram', 'money'],
]) {
    assert.equal(method(code).label, label, `unexpected label for ${code}`);
    assert.equal(method(code).icon, icon, `unexpected icon for ${code}`);
}
assert.equal(method('unknown_provider_42').label, 'unknown_provider_42', 'unknown codes remain visible verbatim');
assert.equal(method('__proto__').label, '__proto__', 'prototype-like codes are also preserved');
assert.equal(method('constructor').label, 'constructor');
assert.equal(method(null).label, '—');
assert.equal(method(undefined).label, '—');
const status = sandbox.exports.paymentRowStatus;
for (const [payment, expected] of [
    [{ requires_approval: true, approval_status: 'pending_review', status: 'pending' }, 'Pending approval'],
    [{ requires_approval: true, approval_status: 'pending', status: 'pending' }, 'Pending approval'],
    [{ requires_approval: true, approval_status: 'approved', status: 'paid' }, 'paid'],
    [{ requires_approval: true, approval_status: 'rejected', status: 'paid' }, 'Rejected'],
    [{ requires_approval: true, approval_status: 'unknown_review', status: 'paid' }, 'unknown review'],
    [{ requires_approval: true, approval_status: null, status: 'paid' }, 'Approval status unavailable'],
    [{ requires_approval: false, status: 'refunded' }, 'refunded'],
    [{}, 'Status unavailable'],
]) assert.equal(status(payment), expected, `incorrect status for ${JSON.stringify(payment)}`);
const accessibleStatus = sandbox.exports.paymentRowAccessibleStatus;
for (const [payment, expected] of [
    [{ removed_at: '2026-12-08T10:00:00Z', status: 'paid' }, 'Deleted, paid'],
    [{ removed_at: '2026-12-08T10:00:00Z', requires_approval: true, approval_status: 'rejected', status: 'paid' }, 'Deleted, Rejected'],
    [{ removed_at: '2026-12-08T10:00:00Z', status: 'refunded' }, 'Deleted, refunded'],
    [{ removed_at: null, status: 'paid' }, 'paid'],
]) assert.equal(accessibleStatus(payment), expected, `incorrect accessible status for ${JSON.stringify(payment)}`);
const approval = sandbox.exports.receiptApprovalLabel;
for (const [value, expected] of [['approved', '✓ Approved'], ['rejected', '✗ Rejected'], ['pending_review', '⏳ Awaiting approval'], ['unknown_review', 'unknown review'], [null, 'Approval status unavailable']]) assert.equal(approval(value), expected);
console.log('Receipt payment labels preserve known and unknown methods and states.');
