import { compileFunction } from "node:vm";
import { beforeAll, describe, expect, it } from "vitest";
import * as obsidianMock from "obsidian";
import { Plugin } from "obsidian";
import type { App, PluginManifest } from "obsidian";
import { createConfiguredApp, createManifest } from "../conftest";
import { buildAndReadProductionBundle } from "./productionBundle";

/**
 * Artifact load gate: the unit suite runs against source modules, so nothing
 * else executes the shipped production byte blob. This test evaluates main.js
 * as CommonJS under the obsidian mock, proves it exports the Plugin subclass as
 * its default and can be instantiated - "the release build actually loads", not
 * merely "the build succeeded". It deliberately does NOT run onload()/onunload():
 * source-level lifecycle is covered by tests/main.test.ts, and an artifact-level
 * onload would duplicate it at high flake cost.
 */

type ModuleLike = { exports: Record<string, unknown> };

/**
 * Evaluate a CommonJS source exactly as Obsidian's loader would: only the
 * `obsidian` module is provided, every other external id throws. That strict
 * stub is the tampering mitigation - a hidden external dependency or smuggled
 * module in the shipped bundle fails here instead of loading in production.
 */
function evaluateCommonJs(source: string): ModuleLike {
  const module: ModuleLike = { exports: {} };
  const requireStub = (id: string): unknown => {
    if (id === "obsidian") return obsidianMock;
    throw new Error(`unexpected external require: ${id}`);
  };
  // The artifact is CommonJS; evaluating it as one is the entire point of this
  // gate. compileFunction has no access to this test's lexical scope, and the
  // strict require stub confines it to the intended module.
  const factory = compileFunction(source, ["require", "module", "exports"]) as (
    require: (id: string) => unknown,
    module: ModuleLike,
    exports: Record<string, unknown>,
  ) => void;
  factory(requireStub, module, module.exports);
  return module;
}

type PluginCtor = new (app: App, manifest: PluginManifest) => Plugin;

let loaded: ModuleLike;

beforeAll(async () => {
	// The snapshot is coherent: the shared build artifact is read under the
	// same lock the sibling bundle suite builds under.
	const { source } = await buildAndReadProductionBundle();
	loaded = evaluateCommonJs(source);
	expect(typeof loaded.exports.default, "bundle did not export a default function").toBe(
		"function",
	);
}, 300_000);

describe("production bundle load", () => {
  it("evaluates as CommonJS and exports the Plugin subclass as default", () => {
    const PluginClass = loaded.exports.default;
    expect(typeof PluginClass).toBe("function");
    expect((PluginClass as PluginCtor).prototype).toBeInstanceOf(Plugin);
  });

  it("instantiates the exported class with the conftest app and manifest", () => {
    const PluginClass = loaded.exports.default as PluginCtor;
    const manifest = createManifest();
    const plugin = new PluginClass(createConfiguredApp(), manifest);
    expect(plugin).toBeInstanceOf(Plugin);
    expect(plugin.manifest.id).toBe("semantic-graph-healer");
  });

  it("rejects a doctored bundle that requires an unexpected module", () => {
    expect(() =>
      evaluateCommonJs("module.exports = {}; require('node:fs');"),
    ).toThrow(/unexpected external require: node:fs/);
  });
});
