import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const dist = resolve(dirname(fileURLToPath(import.meta.url)), "../dist");
const origin = "https://hub.example.test";
const base = process.env.VITE_BASE_PATH ?? "/";
const app = new URL(base, origin);
const html = readFileSync(resolve(dist, "index.html"), "utf8");
const links = [...html.matchAll(/<link\b[^>]*\brel=["']manifest["'][^>]*>/gi)];
assert.equal(links.length, 1, "The app must advertise exactly one manifest");

const href = links[0][0].match(/\bhref=["']([^"']+)["']/)?.[1];
assert.ok(href, "Manifest link must have a URL");
const manifestURL = new URL("manifest.webmanifest", app);
for (const path of ["", "sales/customers", "sales/orders/123", "settings/roles"]) {
    assert.equal(new URL(href, new URL(path, app)).href, manifestURL.href,
        `Manifest URL must remain canonical on ${path || "the app root"}`);
}

const manifest = JSON.parse(readFileSync(resolve(dist, "manifest.webmanifest"), "utf8"));
assert.equal(new URL(manifest.scope, manifestURL).href, app.href);
assert.equal(new URL(manifest.start_url, manifestURL).href, app.href);

for (const asset of [
    ...manifest.icons,
    ...manifest.screenshots,
    ...manifest.shortcuts.flatMap((shortcut) => shortcut.icons),
]) {
    const url = new URL(asset.src, manifestURL);
    assert.ok(url.href.startsWith(app.href), `Manifest asset outside app scope: ${asset.src}`);
    assert.ok(existsSync(resolve(dist, url.pathname.slice(app.pathname.length))),
        `Missing manifest asset: ${asset.src}`);
}
for (const shortcut of manifest.shortcuts) {
    assert.ok(new URL(shortcut.url, manifestURL).href.startsWith(app.href),
        `Shortcut outside app scope: ${shortcut.url}`);
}
console.log(`PWA manifest verified for ${base}: one canonical link, valid JSON, scope, start URL and assets.`);
