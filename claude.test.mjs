import assert from "node:assert/strict";
import test from "node:test";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { prepareClaude, selectProvider } from "./claude-runner.mjs";
import { createObserver, requestAllowed } from "./claude-observer.mjs";

test("chooses one billing source before catalog access", () => {
  const both = { HAS_CLAUDE_TOKEN: "true", HAS_OPENAI_KEY: "true" };
  assert.equal(selectProvider(both), "claude");
  assert.equal(selectProvider({ HAS_CLAUDE_TOKEN: "true" }), "claude");
  assert.equal(selectProvider({ HAS_OPENAI_KEY: "true" }), "codex");
  assert.equal(selectProvider({ ...both, MODEL_PROVIDER: "codex" }), "codex");
  assert.throws(() => selectProvider({}), /CLAUDE_CODE_OAUTH_TOKEN/);
  assert.throws(
    () => selectProvider({ HAS_OPENAI_KEY: "true", MODEL_PROVIDER: "claude" }),
    /CLAUDE_CODE_OAUTH_TOKEN/,
  );
  assert.throws(
    () => selectProvider({ HAS_CLAUDE_TOKEN: "true", MODEL_PROVIDER: "codex" }),
    /OPENAI_API_KEY/,
  );
  assert.throws(
    () => selectProvider({ MODEL_PROVIDER: "other" }),
    /model-provider/,
  );
});

test("forwards the Claude secret only to the pinned first-party step", async () => {
  const { runs } = parse(
    await readFile(new URL("./action.yml", import.meta.url), "utf8"),
  );
  const [step] = runs.steps.filter((step) =>
    step.uses?.startsWith("anthropics/"),
  );
  assert.match(
    step.uses,
    /^anthropics\/claude-code-action\/base-action@[0-9a-f]{40}$/,
  );
  assert.equal(
    step.with.claude_code_oauth_token,
    "${{ inputs.claude-code-oauth-token }}",
  );
  assert.equal(step.with.anthropic_api_key, undefined);
  assert.equal(step.env.ANTHROPIC_AUTH_TOKEN, "");
  assert.equal(step.env.GLUE_CUSTOMER_TOKEN, "");
  assert.equal(step.env.GLUE_INSTALL_TOKEN, "");
  assert.equal(
    step.env.CLAUDE_WORKING_DIR,
    "${{ steps.prepare.outputs.root }}/work",
  );
  assert.match(
    step.with.claude_args,
    /--restricted --tools= --permission-mode dontAsk --strict-mcp-config/,
  );
  for (const other of runs.steps.filter((item) => item !== step)) {
    const serialized = JSON.stringify(other).replaceAll(
      "inputs.claude-code-oauth-token != ''",
      "presence only",
    );
    assert.ok(!serialized.includes("inputs.claude-code-oauth-token"));
  }
});

test("reads only staged files and saves complete, repairable batches", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "storeskills-fixture-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "run"),
    workspace = join(parent, "repo");
  const skill = join(workspace, ".agents/skills/comprehensive-shopify-audit");
  await Promise.all(
    [
      join(root, "checks"),
      join(root, "work"),
      skill,
      join(workspace, "sections"),
      join(workspace, ".git"),
    ].map((dir) => mkdir(dir, { recursive: true })),
  );
  await writeFile(join(skill, "SKILL.md"), "Synthetic audit procedures");
  await writeFile(join(workspace, ".git", "config"), "private fixture");
  await writeFile(join(workspace, "sections/main.liquid"), "Theme fixture");
  await symlink(
    join(workspace, ".git/config"),
    join(workspace, "sections/link.liquid"),
  );
  await symlink(join(workspace, ".git"), join(workspace, "sections/linkdir"));
  const checks = [{ id: "section-heading", category: "experience" }];
  await writeFile(join(root, "checks/section-heading.md"), "Synthetic Check");
  await writeFile(join(root, "catalog.json"), JSON.stringify(checks));
  await writeFile(
    join(root, "schema.json"),
    JSON.stringify({
      $ref: "#/definitions/GlueReviewModelResult",
      definitions: {
        GlueReviewModelResult: {
          type: "object",
          properties: { runtime: { const: "fixture" } },
        },
      },
    }),
  );
  const target = new URL("https://example.com");
  await prepareClaude(root, target, workspace);
  const {
    mcpServers: { audit },
  } = JSON.parse(await readFile(join(root, "observer.json")));
  assert.equal(audit.command, "/usr/bin/env");
  assert.equal(audit.args[0], "-i");
  assert.ok(
    audit.args.every(
      (arg) => !/TOKEN|KEY|GITHUB_ENV|NODE_OPTIONS|CUSTOMER/.test(arg),
    ),
  );
  const call = await createObserver(root, workspace, target);
  const { paths } = await call("list_files", {});
  assert.deepEqual(paths, [
    "catalog.json",
    "checks/section-heading.md",
    "schema.json",
    "skill/SKILL.md",
    "theme/sections/main.liquid",
  ]);
  assert.equal(
    (await call("read_file", { path: "theme/sections/main.liquid" })).text,
    "Theme fixture",
  );
  for (const path of [
    ".git/config",
    "../catalog.json",
    "theme/sections/link.liquid",
    "/proc/self/environ",
  ]) {
    await assert.rejects(call("read_file", { path }), /listed evidence/);
  }
  await assert.rejects(
    call("observe", { path: "https://different.example/" }),
    /configured storefront/,
  );
  await assert.rejects(call("observe", { path: "/checkout" }), /allowed path/);
  await assert.rejects(
    call("observe", { path: "/", filename: "other" }),
    /invalid input/,
  );
  await assert.rejects(call("unknown", {}), /Unknown tool/);
  await assert.rejects(call("finish", {}), /incomplete/);
  const batch = { batch: 1, coverageOutcomes: [], issues: [], limitations: [] };
  await call("save_batch", batch);
  await assert.rejects(call("finish", {}), /incomplete/);
  batch.coverageOutcomes.push({
    coverageIds: ["section-heading"],
    status: "pass",
    detail: "A heading appears in the synthetic section.",
    issueIds: [],
    limitationIds: [],
    dataIds: [],
    findingIds: [],
  });
  await call("save_batch", batch);
  assert.equal((await call("finish", {})).pass, 1);
  assert.deepEqual(
    JSON.parse(await readFile(join(root, "work/report.json"))).coverageOutcomes,
    batch.coverageOutcomes,
  );
  await call("save_batch", { ...batch, coverageOutcomes: [] });
  await assert.rejects(readFile(join(root, "work/report.json")), {
    code: "ENOENT",
  });
  await assert.rejects(call("finish", {}), /incomplete/);
});

test("limits storefront traffic to the target and Shopify asset origins", () => {
  const target = new URL("https://store.example");
  for (const [url, method, expected] of [
    ["/products/shirt", "GET", true],
    ["/products/shirt", "POST", false],
    ["/cart/%61dd.js", "GET", false],
    ["/checkouts/test", "GET", false],
    ["/en-ca/cart/12345%3A1,6789:2", "GET", false],
    ["/fr/buy/12345:1", "GET", false],
    ["/fr/buy/%7EZ2lkOi8vc2hvcGlmeS9Qcm9kdWN0VmFyaWFudC8x%3A1", "GET", false],
    ["/cart", "GET", true],
    ["https://cdn.shopify.com/image.png", "GET", true],
    ["https://other.example/", "GET", false],
    ["https://user:pass@store.example/", "GET", false],
    ["file:///etc/hosts", "GET", false],
  ])
    assert.equal(
      requestAllowed(new URL(url, target), method, target),
      expected,
    );
});
