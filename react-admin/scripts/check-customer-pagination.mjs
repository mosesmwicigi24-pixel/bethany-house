import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

function loadApiModule(filename, modules = {}) {
    const source = fs.readFileSync(new URL(`../src/api/${filename}`, import.meta.url), "utf8");
    const code = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    const sandbox = { exports: {}, require: (name) => modules[name] };
    vm.runInNewContext(code, sandbox);
    return sandbox.exports;
}

const pagination = loadApiModule("pagination.ts");
let response;
let request;
const { customersApi } = loadApiModule("customers.ts", {
    "./pagination": pagination,
    "./client": { get: async (url, options) => { request = { url, options }; return response; } },
});
const plain = (value) => JSON.parse(JSON.stringify(value));
const meta = { total: 53, current_page: 2, last_page: 3 };
const rows = [{ id: 26 }];
response = { data: rows, ...meta };
let result = await customersApi.list({ page: 2, per_page: 25 });
assert.deepEqual(plain(result.meta), meta);
assert.deepEqual(plain(result.data), rows);
assert.equal(request.url, "/v1/admin/customers");
assert.equal(request.options.params.page, 2);
response = { data: [], total: 0, current_page: 1, last_page: 1 };
result = await customersApi.list({ search: "Fictional" });
assert.deepEqual(plain(result.meta), { total: 0, current_page: 1, last_page: 1 });
response = { data: rows, meta };
assert.deepEqual(plain((await customersApi.list()).meta), meta);
response = { data: rows };
assert.equal((await customersApi.list()).meta, undefined);
console.log("Customer list preserves server totals and page metadata across both response formats.");
