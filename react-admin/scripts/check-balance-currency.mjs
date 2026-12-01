import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const source = fs.readFileSync(new URL("../src/pages/pos/balanceCurrencyTotals.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
const sandbox = { exports: {} };
vm.runInNewContext(code, sandbox);
const { balanceTotalsByCurrency } = sandbox.exports;
const plain = (value) => JSON.parse(JSON.stringify(value));

assert.deepEqual(plain(balanceTotalsByCurrency([
    { currency_code: "KES", balance: 100 }, { currency_code: "usd", balance: 20 },
    { currency_code: "KES", balance: 30 }, { currency_code: "ZMW", balance: 7 },
])), [["KES", 130], ["USD", 20], ["ZMW", 7]], "mixed-currency search results must remain separate");
assert.deepEqual(plain(balanceTotalsByCurrency([{ currency_code: null, balance: 3 }])), [["Unknown currency", 3]], "missing currency must not be guessed as KES");
assert.deepEqual(plain(balanceTotalsByCurrency([])), []);
console.log("Outstanding balance page totals stay in their original currencies.");
