import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

function manifest(directory) {
  const data = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
  assert.ok(data?.exports, directory);
  return { ...data };
}

// typeof import(...) checks runtime values. Check the type-only exports separately,
// including aliases that the entry point re-exports from an internal module.
export async function checkContract(cwd, name, previous, declarations) {
  const current = join(cwd, "node_modules", name);
  const baseline = join(cwd, "node_modules", previous);
  const before = manifest(baseline);
  const after = manifest(current);
  for (const field of [
    "name",
    "type",
    "main",
    "types",
    "engines",
    "bin",
    "dependencies",
    "optionalDependencies",
    "peerDependencies",
    "peerDependenciesMeta",
    "sideEffects",
  ]) {
    assert.deepEqual(after[field], before[field], `${name} changed ${field}`);
  }
  const entries = [];
  for (const [path, entry] of Object.entries(before.exports)) {
    const label = name + path.slice(1);
    assert.deepEqual(after.exports[path], entry, `${label} changed the published import path`);
    if (typeof entry === "string") {
      assert.ok(existsSync(join(current, entry)), `${label} is missing from the archive`);
      continue;
    }
    // Baseline declarations are outside node_modules to prevent package ID deduplication.
    entries.push({
      label,
      js: entry.import,
      old: resolve(cwd, declarations, entry.types.replace(/^\.\/dist\//u, "")),
      next: resolve(current, entry.types),
    });
  }
  // A stale declaration can describe a function missing from the published JavaScript.
  await Promise.all(
    entries.map(async ({ label, js }) => {
      const [oldModule, nextModule] = await Promise.all(
        [baseline, current].map((dir) => import(pathToFileURL(resolve(dir, js)).href)),
      );
      for (const key of Object.keys(oldModule)) {
        assert.ok(Object.hasOwn(nextModule, key), `${label} lost runtime export ${key}`);
        assert.equal(typeof nextModule[key], typeof oldModule[key], `${label} changed runtime export ${key}`);
      }
    }),
  );
  const program = ts.createProgram(
    entries.flatMap(({ old, next }) => [old, next]),
    {
      module: ts.ModuleKind.NodeNext,
      target: ts.ScriptTarget.ES2023,
      types: [],
      strict: true,
      exactOptionalPropertyTypes: true,
    },
  );
  const checker = program.getTypeChecker();
  function symbols(path) {
    const file = program.getSourceFile(path);
    assert.ok(file, path);
    const module = checker.getSymbolAtLocation(file);
    assert.ok(module, path);
    const exports = checker.getExportsOfModule(module);
    assert.ok(exports.length, path);
    return new Map(
      exports.map((symbol) => [
        symbol.name,
        symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol,
      ]),
    );
  }
  // Type parameters in distinct declarations have separate identities. Freeze generic
  // declarations including constraints and defaults, ignoring formatting and documentation.
  const printer = ts.createPrinter({ removeComments: true });
  function generic(symbol) {
    const nodes = symbol.getDeclarations() ?? [];
    if (!nodes.some((node) => node.typeParameters?.length)) return;
    return nodes.map((node) => printer.printNode(ts.EmitHint.Unspecified, node, node.getSourceFile()));
  }
  let count = 0;
  for (const { label, old, next } of entries) {
    const currentSymbols = symbols(next);
    for (const [key, symbol] of symbols(old)) {
      const currentSymbol = currentSymbols.get(key);
      const description = `${label} export ${key}`;
      assert.ok(currentSymbol, `${description} was removed`);
      const kinds = ts.SymbolFlags.Type | ts.SymbolFlags.Value;
      assert.equal(currentSymbol.flags & kinds, symbol.flags & kinds, `${description} changed kind`);
      if (!(symbol.flags & ts.SymbolFlags.Type) || symbol.flags & ts.SymbolFlags.Value) continue;
      count++;
      const original = generic(symbol);
      const replacement = generic(currentSymbol);
      if (original || replacement) {
        assert.deepEqual(replacement, original, `${description} changed generic declaration`);
        continue;
      }
      const a = checker.getDeclaredTypeOfSymbol(symbol);
      const b = checker.getDeclaredTypeOfSymbol(currentSymbol);
      // Assignability alone can miss a deleted optional field or a type replaced with any.
      assert.equal(b.flags & ts.TypeFlags.Any, a.flags & ts.TypeFlags.Any, `${description} changed to or from any`);
      const fields = new Set(checker.getPropertiesOfType(b).map((field) => field.name));
      for (const property of checker.getPropertiesOfType(a)) {
        assert.ok(fields.has(property.name), `${description} lost property ${property.name}`);
      }
      assert.ok(checker.isTypeAssignableTo(a, b), `${description} no longer accepts the previous type`);
      assert.ok(checker.isTypeAssignableTo(b, a), `${description} no longer satisfies the previous type`);
    }
  }
  assert.ok(count, `Expected type-only exports for ${name}`);
  console.log("Checked", count, "type-only exports in", name, "against", before.version);
}
