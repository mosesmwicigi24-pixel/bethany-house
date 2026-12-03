import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const source = fs.readFileSync(new URL("../src/api/pagination.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
const sandbox = { exports: {} };
vm.runInNewContext(code, sandbox);
const { paginationMeta } = sandbox.exports;
const plain = (value) => JSON.parse(JSON.stringify(value));
const expected = { total: 58, current_page: 2, last_page: 3 };
assert.deepEqual(plain(paginationMeta(expected)), expected, "Laravel's flat metadata should enable page navigation");
assert.deepEqual(plain(paginationMeta({ meta: expected })), expected, "nested metadata remains compatible");
assert.equal(paginationMeta({}), undefined, "missing metadata is not invented");
console.log("Shipment search supports both paginated response formats.");
