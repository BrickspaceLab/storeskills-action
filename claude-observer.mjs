import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import {
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { fileURLToPath } from "node:url";
import Ajv from "ajv";
import { chromium } from "playwright";
import { validateReport } from "./report.mjs";
import { isObservation } from "./read-only-browser.js";

const text = { type: "string" };
const offset = { type: "integer", minimum: 0 };
const items = { type: "array", items: { type: "object" } };
const tools = [];
const validators = new Map();
const ajv = new Ajv();
function tool(name, description, properties, required = []) {
  const inputSchema = {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  };
  tools.push({ name, description, inputSchema });
  validators.set(name, ajv.compile(inputSchema));
}
tool(
  "list_files",
  "List staged evidence files by prefix, 100 at a time. Use the returned offset for the next page.",
  { prefix: text, offset },
);
tool(
  "read_file",
  "Read a listed evidence file, in pages of 16,000 characters.",
  { path: text, offset },
  ["path"],
);
tool(
  "observe",
  "Inspect a public storefront route. Returns title, accessibility snapshot, recent requests and console messages. Use a path on the configured store and optional viewport width. Worker, popup and off-origin requests may be blocked by the observer; treat affected behavior as a limitation.",
  { path: text, width: { type: "integer", minimum: 320, maximum: 2560 } },
);
tool(
  "save_batch",
  "Checkpoint or replace one numbered report batch. Use canonical schema entries and unique result IDs across batches. A shared Issue or Limitation need only appear once.",
  {
    batch: { type: "integer", minimum: 0, maximum: 9999 },
    issues: items,
    limitations: items,
    coverageOutcomes: items,
  },
  ["batch", "issues", "limitations", "coverageOutcomes"],
);
tool(
  "finish",
  "Assemble the saved batches, verify the entire report, and write the canonical result. Repair any validation errors before finishing.",
  {},
);

const themeDirs = [
  "assets",
  "blocks",
  "config",
  "layout",
  "locales",
  "sections",
  "snippets",
  "templates",
];
const themeFile = /\.(?:liquid|json|css|js)$/i;
const skillFile = /\.(?:md|json)$/i;
// Enumerate regular files only. A checkout must never turn an evidence path into a runner file.
async function indexTree(files, base, prefix, accepts, relativeDir = "") {
  const dir = join(base, relativeDir);
  if ((await realpath(dir).catch(() => null)) !== dir) return;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const path = join(relativeDir, entry.name);
    if (entry.isDirectory())
      await indexTree(files, base, prefix, accepts, path);
    else if (entry.isFile() && accepts.test(entry.name))
      files.set(`${prefix}/${path}`, join(base, path));
  }
}

export function requestAllowed(url, method, target) {
  const origins = [
    target.origin,
    "https://cdn.shopify.com",
    "https://fonts.shopifycdn.com",
  ];
  return (
    origins.includes(url.origin) &&
    !url.username &&
    !url.password &&
    isObservation(method, url.pathname)
  );
}

// Chromium pauses every redirect hop. Its own network path points at a closed
// proxy so workers, popups and other targets without this handler fail closed.
async function guardPage(page, context, target, requests) {
  const session = await context.newCDPSession(page);
  session.on(
    "Fetch.requestPaused",
    async ({ requestId, request, resourceType }) => {
      let response;
      try {
        const url = new URL(request.url);
        if (
          !requestAllowed(url, request.method, target) ||
          (resourceType === "Document" && url.origin !== target.origin)
        ) {
          throw new Error("Outside the storefront observation policy.");
        }
        response = await context.request.fetch(url.href, {
          method: request.method,
          headers: {
            ...request.headers,
            "Accept-Encoding": "gzip, deflate, br",
          },
          maxRedirects: 0,
          timeout: 12000,
        });
        const status = response.status();
        if (requests.length < 100)
          requests.push({ path: url.origin + url.pathname, status });
        // The HTTP client returns a decoded body. Chromium supplies its length.
        const responseHeaders = response
          .headersArray()
          .filter(
            ({ name }) =>
              ![
                "content-encoding",
                "content-length",
                "transfer-encoding",
              ].includes(name.toLowerCase()),
          );
        await session.send("Fetch.fulfillRequest", {
          requestId,
          responseCode: status,
          responseHeaders,
          body: (await response.body()).toString("base64"),
        });
      } catch {
        await session
          .send("Fetch.failRequest", {
            requestId,
            errorReason: "BlockedByClient",
          })
          .catch(() => {});
      } finally {
        await response?.dispose().catch(() => {});
      }
    },
  );
  await session.send("Fetch.enable", {
    patterns: [{ urlPattern: "*", requestStage: "Request" }],
  });
}

export async function observe(target, args) {
  const url = new URL(args.path ?? target.href, target);
  if (url.origin !== target.origin || !requestAllowed(url, "GET", target))
    throw new Error("Use an allowed path on the configured storefront.");
  const browser = await chromium.launch({
    args: [
      "--proxy-server=http://127.0.0.1:0",
      "--proxy-bypass-list=<-loopback>",
    ],
  });
  try {
    const context = await browser.newContext({
      serviceWorkers: "block",
      acceptDownloads: false,
      viewport: { width: args.width ?? 1280, height: 900 },
    });
    const requests = [];
    await context.routeWebSocket("**/*", (socket) => socket.close());
    const page = await context.newPage();
    await guardPage(page, context, target, requests);
    const navigation = { waitUntil: "domcontentloaded", timeout: 30000 };
    // Preview selectors can establish cookies on the configured entry URL.
    // Bootstrap a fresh anonymous context even if the first call is for a PDP.
    if (url.href !== target.href) {
      const entry = await page.goto(target.href, navigation);
      if (!entry?.ok())
        throw new Error(
          "The configured storefront entry could not establish the observation session.",
        );
      requests.length = 0;
    }
    const messages = [];
    page.on("console", (msg) => {
      if (messages.length < 30 && ["error", "warning"].includes(msg.type()))
        messages.push(msg.text().slice(0, 450));
    });
    await page.goto(url.href, navigation);
    if (new URL(page.url()).origin !== target.origin)
      throw new Error("Navigation left the configured storefront.");
    return {
      path: new URL(page.url()).pathname,
      title: await page.title(),
      snapshot: (
        await page.locator("body").ariaSnapshot({ timeout: 6000 })
      ).slice(0, 24000),
      requests,
      console: messages,
    };
  } finally {
    await browser.close();
  }
}

export async function createObserver(root, workspace, target) {
  root = await realpath(root);
  workspace = await realpath(workspace);
  const files = new Map([
    ["catalog.json", join(root, "catalog.json")],
    ["schema.json", join(root, "schema.json")],
  ]);
  await indexTree(files, join(root, "checks"), "checks", /\.md$/i);
  const skill = join(workspace, ".agents/skills/comprehensive-shopify-audit");
  const entry = join(skill, "SKILL.md");
  if ((await realpath(entry).catch(() => null)) !== entry)
    throw new Error(
      "The installed audit skill entry must be a regular contained file.",
    );
  files.set("skill/SKILL.md", entry);
  for (const group of ["core", "workflows", "tools"])
    await indexTree(
      files,
      join(skill, "references", group),
      `skill/references/${group}`,
      skillFile,
    );
  for (const dir of themeDirs)
    await indexTree(files, join(workspace, dir), `theme/${dir}`, themeFile);
  const paths = [...files.keys()].sort();
  const schema = JSON.parse(await readFile(files.get("schema.json")));
  const catalog = JSON.parse(await readFile(files.get("catalog.json")));
  return async (name, args) => {
    if (!validators.get(name)?.(args))
      throw new Error("Unknown tool or invalid input.");
    const start = args.offset ?? 0;
    if (name === "list_files") {
      const matches = paths.filter((path) =>
        path.startsWith(args.prefix ?? ""),
      );
      return {
        paths: matches.slice(start, start + 100),
        nextOffset: start + 100 < matches.length ? start + 100 : null,
      };
    }
    if (name === "read_file") {
      const file = files.get(args.path);
      if (!file || (await realpath(file).catch(() => null)) !== file)
        throw new Error("Choose a listed evidence file.");
      const source = await readFile(file, "utf8");
      return {
        text: source.slice(start, start + 16000),
        nextOffset: start + 16000 < source.length ? start + 16000 : null,
      };
    }
    if (name === "observe") return observe(target, args);
    const out = join(root, "work");
    if (name === "save_batch") {
      const file = join(out, `batch-${args.batch}.json`);
      // A correction requires a fresh successful validation before the job can upload.
      await rm(join(out, "report.json"), { force: true });
      await writeFile(`${file}.tmp`, JSON.stringify(args));
      await rename(`${file}.tmp`, file);
      return { saved: args.batch };
    }
    const report = {
      runtime:
        schema.definitions.GlueReviewModelResult.properties.runtime.const,
      data: [],
      findings: [],
      issues: [],
      changes: [],
      strengths: [],
      coverageOutcomes: [],
      limitations: [],
    };
    const batchFiles = (await readdir(out))
      .filter((path) => /^batch-\d+\.json$/.test(path))
      .sort((a, b) => parseInt(a.slice(6)) - parseInt(b.slice(6)));
    for (const file of batchFiles) {
      const batch = JSON.parse(await readFile(join(out, file)));
      for (const field of ["issues", "limitations", "coverageOutcomes"])
        report[field].push(...batch[field]);
    }
    const counts = validateReport(report, schema, catalog);
    await writeFile(join(out, "report.json.tmp"), JSON.stringify(report));
    await rename(join(out, "report.json.tmp"), join(out, "report.json"));
    return counts;
  };
}

async function serve() {
  const [root, workspace, storefront] = process.argv.slice(2);
  const call = await createObserver(root, workspace, new URL(storefront));
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of input) {
    let id = null;
    try {
      const message = JSON.parse(line);
      if (!("id" in message)) continue;
      id = message.id;
      let result;
      switch (message.method) {
        case "initialize":
          result = {
            protocolVersion: message.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "storeskills-observer", version: "1.0.0" },
          };
          break;
        case "ping":
          result = {};
          break;
        case "tools/list":
          result = { tools };
          break;
        case "tools/call": {
          try {
            const value = await call(
              message.params.name,
              message.params.arguments ?? {},
            );
            result = {
              content: [{ type: "text", text: JSON.stringify(value) }],
            };
          } catch (error) {
            result = {
              isError: true,
              content: [{ type: "text", text: error.message.slice(0, 500) }],
            };
          }
          break;
        }
        default:
          throw new Error("Unsupported MCP method.");
      }
      process.stdout.write(
        JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n",
      );
    } catch {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: "Unsupported MCP request." },
        }) + "\n",
      );
    }
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await serve();
