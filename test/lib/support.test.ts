import { expect, test } from "bun:test";
import { helpUrlFor, searchSupportDocs } from "../../src/lib/support";

const doc = {
  path: "/guide/help#logitech",
  title: "My Logitech mouse feels delayed, or runs at 125 Hz",
  section: "Guide",
  kind: "help" as const,
  text: "Connect the box on the dashboard. Press Force 1000 Hz.",
  url: "https://medius.k4tech.net/guide/help#logitech",
};

test("helpUrlFor derives the Help page from the search endpoint", () => {
  expect(helpUrlFor("https://medius.k4tech.net/api/support/search")).toBe("https://medius.k4tech.net/guide/help");
  expect(helpUrlFor("not a url")).toBe("https://medius.k4tech.net/guide/help");
});

test("posts the query and limit as JSON and reads the ranked docs back", async () => {
  let sent: { url: string; init: RequestInit } | undefined;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    sent = { url, init };
    return new Response(JSON.stringify({ results: [doc], helpUrl: "https://docs.test/help" }), { status: 200 });
  }) as unknown as typeof fetch;
  const out = await searchSupportDocs({
    url: "https://docs.test/api/support/search",
    query: "logitech 125hz",
    limit: 2,
    fetchImpl,
  });
  expect(out).toEqual({ docs: [doc], helpUrl: "https://docs.test/help" });
  expect(sent!.url).toBe("https://docs.test/api/support/search");
  expect(sent!.init.method).toBe("POST");
  expect(JSON.parse(String(sent!.init.body))).toEqual({ query: "logitech 125hz", limit: 2 });
});

test("returns null docs on network, HTTP or malformed responses, and [] for no matches", async () => {
  const call = (fetchImpl: typeof fetch) =>
    searchSupportDocs({ url: "https://docs.test/api/support/search", query: "x", limit: 3, fetchImpl });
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

test("rejects a reply with a malformed or empty row and respects the limit", async () => {
  const call = async (results: unknown[]) =>
    searchSupportDocs({
      url: "https://docs.test/api/support/search",
      query: "x",
      limit: 2,
      fetchImpl: (async () => new Response(JSON.stringify({ results, helpUrl: "https://docs.test/help" }), { status: 200 })) as unknown as typeof fetch,
    });
  expect((await call([doc, { path: "/x", title: "X" }])).docs).toBeNull();
  expect((await call([{ ...doc, title: "  " }])).docs).toBeNull();
  expect((await call([{ ...doc, kind: "external" }])).docs).toBeNull();
  expect((await call([{ ...doc, kind: "bogus" }])).docs).toBeNull();
  expect((await call([{ ...doc, kind: 2 }])).docs).toBeNull();
  expect((await call([{ ...doc, section: "" }])).docs).toBeNull();
  expect((await call([{ ...doc, url: "not a url" }])).docs).toBeNull();
  expect((await call([{ ...doc, path: "guide/help" }])).docs).toBeNull();
  const out = await call([doc, { ...doc, path: "/y" }, { ...doc, path: "/z" }]);
  expect(out.docs!.map((d) => d.path)).toEqual(["/guide/help#logitech", "/y"]);
});
