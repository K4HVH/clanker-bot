import { expect, test } from "bun:test";
import { helpUrlFor, searchDocs } from "../../src/lib/docs-search";

const doc = {
  path: "/guide/help#logitech",
  title: "My Logitech mouse feels delayed, or runs at 125 Hz",
  kind: "help" as const,
  section: "Guide",
  crumb: "Help",
  caption: null,
  text: "Connect the box on the dashboard. Press Force 1000 Hz.",
  snippet: "Connect the box on the dashboard.",
  url: "https://medius.k4tech.net/guide/help#logitech",
};

test("helpUrlFor derives the Help page from the search endpoint", () => {
  expect(helpUrlFor("https://medius.k4tech.net/api/search")).toBe("https://medius.k4tech.net/guide/help");
  expect(helpUrlFor("not a url")).toBe("https://medius.k4tech.net/guide/help");
});

test("posts the query, limit and internal kinds as JSON and reads docs back", async () => {
  let sent: { url: string; init: RequestInit } | undefined;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    sent = { url, init };
    return new Response(JSON.stringify({ results: [doc], helpUrl: "https://docs.test/help" }), { status: 200 });
  }) as unknown as typeof fetch;
  const out = await searchDocs({ url: "https://docs.test/api/search", query: "logitech 125hz", limit: 2, fetchImpl });
  expect(out).toEqual({ docs: [doc], helpUrl: "https://docs.test/help" });
  expect(sent!.url).toBe("https://docs.test/api/search");
  expect(sent!.init.method).toBe("POST");
  expect(JSON.parse(String(sent!.init.body))).toEqual({
    query: "logitech 125hz",
    limit: 2,
    kinds: ["help", "docs", "releases", "devices"],
  });
});

test("accepts an empty text entry as valid, and rejects malformed rows", async () => {
  const call = (results: unknown[]) =>
    searchDocs({
      url: "https://docs.test/api/search",
      query: "x",
      limit: 5,
      fetchImpl: (async () => new Response(JSON.stringify({ results, helpUrl: "https://docs.test/help" }), { status: 200 })) as unknown as typeof fetch,
    });
  expect((await call([{ ...doc, text: "", snippet: "" }])).docs).toEqual([{ ...doc, text: "", snippet: "" }]);
  for (const bad of [
    { ...doc, title: " " },
    { ...doc, kind: "nonsense" },
    { ...doc, kind: "external" },
    { ...doc, section: "" },
    { ...doc, url: "not a url" },
    { ...doc, url: "https://docs.test/help\nfoo" },
    { ...doc, url: "https://docs.test/foo)bar" },
    { ...doc, path: "guide/help" },
    { ...doc, crumb: 4 },
    { ...doc, caption: 2 },
    { ...doc, text: undefined },
    { ...doc, snippet: undefined },
  ]) {
    expect((await call([bad as never])).docs, JSON.stringify(bad)).toBeNull();
  }
});

test("returns null docs on network, HTTP or malformed responses, and [] for no matches", async () => {
  const call = (fetchImpl: typeof fetch) =>
    searchDocs({ url: "https://docs.test/api/search", query: "x", limit: 3, fetchImpl });
  expect((await call((async () => { throw new Error("down"); }) as unknown as typeof fetch)).docs).toBeNull();
  expect((await call((async () => new Response("nope", { status: 500 })) as unknown as typeof fetch)).docs).toBeNull();
  expect((await call((async () => new Response("{", { status: 200 })) as unknown as typeof fetch)).docs).toBeNull();
  expect(
    (await call((async () => new Response(JSON.stringify({ results: "x" }), { status: 200 })) as unknown as typeof fetch)).docs,
  ).toBeNull();
  const empty = await call(
    (async () => new Response(JSON.stringify({ results: [], helpUrl: "https://docs.test/help" }), { status: 200 })) as unknown as typeof fetch,
  );
  expect(empty).toEqual({ docs: [], helpUrl: "https://docs.test/help" });
});

test("clips a long or multi-byte query to the endpoint's query and body limits", async () => {
  const seen: string[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    seen.push(String(init.body));
    return new Response(JSON.stringify({ results: [], helpUrl: "https://docs.test/help" }), { status: 200 });
  }) as unknown as typeof fetch;
  await searchDocs({ url: "https://docs.test/api/search", query: "x".repeat(600), limit: 3, fetchImpl });
  const long = JSON.parse(seen[0]!) as { query: string };
  expect(long.query.length).toBe(500);
  await searchDocs({ url: "https://docs.test/api/search", query: "😀".repeat(500), limit: 3, fetchImpl });
  expect(new TextEncoder().encode(seen[1]!).byteLength).toBeLessThanOrEqual(2048);
  expect((JSON.parse(seen[1]!) as { query: string }).query.length).toBeLessThanOrEqual(500);
});

test("rejects a malformed helpUrl and answers nothing for an empty query", async () => {
  const bad = await searchDocs({
    url: "https://docs.test/api/search",
    query: "x",
    limit: 3,
    fetchImpl: (async () => new Response(JSON.stringify({ results: [], helpUrl: "javascript:alert(1)" }), { status: 200 })) as unknown as typeof fetch,
  });
  expect(bad.docs).toBeNull();
  const badControl = await searchDocs({
    url: "https://docs.test/api/search",
    query: "x",
    limit: 3,
    fetchImpl: (async () => new Response(JSON.stringify({ results: [], helpUrl: "https://docs.test/help\nfoo" }), { status: 200 })) as unknown as typeof fetch,
  });
  expect(badControl.docs).toBeNull();
  let called = false;
  const empty = await searchDocs({
    url: "https://docs.test/api/search",
    query: "   ",
    limit: 3,
    fetchImpl: (async () => {
      called = true;
      return new Response("{}");
    }) as unknown as typeof fetch,
  });
  expect(empty.docs).toEqual([]);
  expect(called).toBe(false);
});

test("respects the limit and rejects a reply with a malformed row", async () => {
  const call = async (results: unknown[]) =>
    searchDocs({
      url: "https://docs.test/api/search",
      query: "x",
      limit: 2,
      fetchImpl: (async () => new Response(JSON.stringify({ results, helpUrl: "https://docs.test/help" }), { status: 200 })) as unknown as typeof fetch,
    });
  expect((await call([doc, { ...doc, path: "/y" }, { ...doc, path: "/z" }])).docs!.map((d) => d.path)).toEqual([
    "/guide/help#logitech",
    "/y",
  ]);
  expect((await call([doc, { ...doc, title: "" }])).docs).toBeNull();
});

import { askDocs } from "../../src/lib/docs-search";

test("askDocs posts query and limit to the answer endpoint and reads Help answers with scores", async () => {
  let sent: { url: string; init: RequestInit } | undefined;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    sent = { url, init };
    return new Response(
      JSON.stringify({ query: "logitech", confident: true, results: [{ ...doc, score: 7.5 }], helpUrl: "https://docs.test/help" }),
      { status: 200 },
    );
  }) as unknown as typeof fetch;
  const out = await askDocs({ url: "https://docs.test/api/answer", query: " logitech ", limit: 2, fetchImpl });
  expect(out).toEqual({ docs: [{ ...doc, score: 7.5 }], confident: true, helpUrl: "https://docs.test/help" });
  expect(sent!.url).toBe("https://docs.test/api/answer");
  expect(sent!.init.method).toBe("POST");
  expect(JSON.parse(String(sent!.init.body))).toEqual({ query: "logitech", limit: 2 });
});

test("askDocs carries confident false through, rejects malformed answer rows, and fails open", async () => {
  const call = (body: unknown, status = 200) =>
    askDocs({
      url: "https://docs.test/api/answer",
      query: "x",
      limit: 3,
      fetchImpl: (async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })) as unknown as typeof fetch,
    });
  const low = await call({ confident: false, results: [{ ...doc, score: -2 }], helpUrl: "https://docs.test/help" });
  expect(low.docs).toHaveLength(1);
  expect(low.confident).toBe(false);
  for (const results of [
    [{ ...doc, score: "7" }],
    [{ ...doc, kind: "docs", score: 7 }],
    [{ ...doc, path: "guide/help", score: 7 }],
    [{ ...doc, title: "", score: 7 }],
    [{ ...doc, url: "javascript:alert(1)", score: 7 }],
  ]) {
    expect((await call({ confident: true, results, helpUrl: "https://docs.test/help" })).docs, JSON.stringify(results)).toBeNull();
  }
  expect((await call({ results: [doc], helpUrl: "https://docs.test/help" })).docs).toBeNull();
  expect((await call({ confident: true, results: [], helpUrl: "javascript:alert(1)" })).docs).toBeNull();
  expect((await call({ confident: true, results: [], helpUrl: "https://docs.test/help\nfoo" })).docs).toBeNull();
  expect((await call("nope", 500)).docs).toBeNull();
  expect((await call("{")).docs).toBeNull();
});

test("askDocs skips the request for an empty query and clips long queries under 2 KB", async () => {
  let called = false;
  const empty = await askDocs({
    url: "https://docs.test/api/answer",
    query: "  ",
    limit: 3,
    fetchImpl: (async () => {
      called = true;
      return new Response("{}");
    }) as unknown as typeof fetch,
  });
  expect(empty).toEqual({ docs: [], confident: false, helpUrl: "https://docs.test/guide/help" });
  expect(called).toBe(false);
  const seen: string[] = [];
  await askDocs({
    url: "https://docs.test/api/answer",
    query: "😀".repeat(500),
    limit: 3,
    fetchImpl: (async (_url: string, init: RequestInit) => {
      seen.push(String(init.body));
      return new Response(JSON.stringify({ confident: false, results: [], helpUrl: "https://docs.test/help" }));
    }) as unknown as typeof fetch,
  });
  expect(new TextEncoder().encode(seen[0]!).byteLength).toBeLessThanOrEqual(2048);
  expect((JSON.parse(seen[0]!) as { query: string }).query.length).toBeLessThanOrEqual(500);
});
