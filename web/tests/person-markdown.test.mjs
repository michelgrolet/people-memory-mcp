import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// The dashboard is one file with no build step, so the functions under test are cut out of it and
// evaluated as they ship. A renamed function throws here instead of silently testing nothing.
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
function slice(declaration) {
  const start = html.indexOf(declaration);
  if (start === -1) throw new Error(`web/index.html no longer declares: ${declaration}`);
  const open = html.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < html.length; i++) {
    if (html[i] === "{") depth++;
    else if (html[i] === "}" && --depth === 0) return html.slice(start, i + 1);
  }
  throw new Error(`unbalanced braces after: ${declaration}`);
}
const ctx = vm.createContext({});
vm.runInContext(slice("function personMarkdown("), ctx);
const markdown = p => vm.runInContext(`personMarkdown(${JSON.stringify(p)})`, ctx);
const empty = { identifiers: [], facts: [], affiliations: [], interactions: [] };

test("a full record keeps every section, in order", () => {
  assert.equal(markdown({
    name: "Wren Halloway", org: "Halloway & Sons", role: "Clerk", callEvery: 14, callDueOn: "2026-03-01",
    summary: "Met at a **workshop**.\n\n- likes boats",
    identifiers: [{ kind: "email", value: "wren@example.invalid" }],
    facts: [{ key: "hobby", value: "sailing\nand rowing", date: "2025" }, { key: "children", value: null, num: 0 }],
    affiliations: [{ org_name: "Rowing Club", role: "Treasurer", since: "2020", until: null }],
    interactions: [{ happened_on: "2026-02-15", channel: "call", summary: null }],
  }), `# Wren Halloway

## Profile

- **Organization:** Halloway & Sons
- **Role:** Clerk
- **Call every:** 14 days
- **Next call:** 2026-03-01

## Summary

Met at a **workshop**.

- likes boats

## Identifiers

- **email:** wren@example.invalid

## Facts

- **hobby:** sailing and rowing (2025)
- **children:** 0

## Affiliations

- **Rowing Club:** Treasurer, 2020

## Interactions

- **2026-02-15:** call
`);
});

test("an empty record is only its name", () => {
  assert.equal(markdown({ name: "Alder Brennick", summary: "  ", ...empty }), "# Alder Brennick\n");
});
