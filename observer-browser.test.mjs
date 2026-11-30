import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { observe } from "./claude-observer.mjs";

async function loopback(t, handle) {
  const server = createServer(handle);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  return `http://127.0.0.1:${server.address().port}`;
}

test(
  "observations keep preview selection and check each native redirect",
  { timeout: 45000 },
  async (t) => {
    const outsideRequests = [];
    const outside = await loopback(t, (req, res) => {
      outsideRequests.push(req.url);
      res.writeHead(200).end();
    });
    const requests = [];
    const workerResult = Promise.withResolvers();
    const store = await loopback(t, (req, res) => {
      const url = new URL(req.url, "http://fixture.invalid");
      const path = url.pathname;
      const cookie = req.headers.cookie ?? "";
      requests.push({ path, cookie });
      const redirect = (location) => res.writeHead(302, { location }).end();
      const js = (source) =>
        res.writeHead(200, { "content-type": "text/javascript" }).end(source);
      const html = (source) =>
        res.writeHead(200, { "content-type": "text/html" }).end(source);
      switch (path) {
        case "/preview":
          if (url.searchParams.get("preview_theme_id") !== "99") break;
          res.setHeader(
            "set-cookie",
            "theme=preview; HttpOnly; SameSite=Lax; Path=/",
          );
          return redirect("/");
        case "/":
          return html("<h1>Store home</h1>");
        case "/products/first":
        case "/collections/all": {
          // A blob worker starts even when its unguarded network route is closed.
          const workerCode = `fetch(${JSON.stringify(outside + "/worker")}, {mode:"no-cors"})
          .then(() => postMessage("reached"), () => postMessage("blocked"));`;
          const probe =
            path === "/products/first"
              ? `<script>
          const worker = new Worker(URL.createObjectURL(new Blob([${JSON.stringify(workerCode)}], {type:"text/javascript"})));
          worker.onmessage = event => fetch("/worker-result?status=" + event.data);
          </script><script defer src="/wait-for-worker.js"></script>`
              : "";
          return html(`<title>${cookie.includes("theme=preview") ? "Preview theme" : "Published theme"}</title>
          <h1>Waiting for module</h1>
          ${probe}
          <script type="module" src="/assets/entry.js"></script>
          <script defer src="/assets/payment-route.js"></script>
          <script defer src="/assets/offsite.js"></script>`);
        }
        case "/worker-result":
          workerResult.resolve(url.searchParams.get("status"));
          return res.writeHead(204).end();
        case "/wait-for-worker.js": {
          const deadline = setTimeout(
            () => workerResult.resolve("timed out"),
            6000,
          );
          return workerResult.promise.then(() => {
            clearTimeout(deadline);
            js("");
          });
        }
        case "/assets/entry.js":
          return redirect("/assets/current.js");
        case "/assets/current.js":
          return redirect("/releases/v2/entry.js");
        case "/releases/v2/entry.js":
          return js(
            'import { label } from "./dep.js"; document.querySelector("h1").textContent = label;',
          );
        case "/releases/v2/dep.js":
          return js('export const label = "Module loaded from release";');
        case "/assets/payment-route.js":
          return redirect("/allowed/checkout-hop.js");
        case "/allowed/checkout-hop.js":
          return redirect("/checkout/private");
        case "/assets/offsite.js":
          return redirect("/allowed/offsite-hop.js");
        case "/allowed/offsite-hop.js":
          return redirect(outside + "/private");
      }
      res.writeHead(404).end();
    });
    const preview = new URL("/preview?preview_theme_id=99", store);
    for (const path of ["/products/first", "/collections/all"]) {
      const result = await observe(preview, { path });
      assert.equal(result.path, path);
      assert.equal(result.title, "Preview theme");
      assert.match(result.snapshot, /Module loaded from release/);
    }
    assert.deepEqual(requests[0], { path: "/preview", cookie: "" });
    const paths = requests.map(({ path }) => path);
    assert.ok(paths.includes("/allowed/checkout-hop.js"));
    assert.ok(paths.includes("/allowed/offsite-hop.js"));
    assert.ok(!paths.includes("/checkout/private"));
    assert.ok(!paths.includes("/assets/dep.js"));
    assert.equal(await workerResult.promise, "blocked");
    assert.deepEqual(outsideRequests, []);
  },
);
