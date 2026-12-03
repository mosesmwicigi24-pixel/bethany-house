import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const source = fs.readFileSync(new URL("../src/pages/sales/search/pendingSourceLabel.ts", import.meta.url), "utf8");
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
const sandbox = { exports: {} };
vm.runInNewContext(code, sandbox);
const { pendingSourceLabel } = sandbox.exports;
for (const ambiguous of ["pos", "online", null, "unknown"]) {
    assert.equal(pendingSourceLabel(ambiguous), "Pending order", `${ambiguous} must not imply an unverified sales channel`);
}
for (const [source, label] of [["till", "Till sale"], ["web", "Web order"], ["chat", "Chat order"], ["whatsapp", "Chat order"], ["quoted", "Quoted sale"]]) {
    assert.equal(pendingSourceLabel(source), `Pending · ${label}`);
}
console.log("Pending sources only identify unambiguous sales channels.");
