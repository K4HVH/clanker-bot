import { expect, test } from "bun:test";
import { askJev, buildJevRequest, jevEndpoint, readJevResponse } from "../../src/lib/jev";
import type { SupportDoc } from "../../src/lib/support";

const doc: SupportDoc = {
  path: "/guide/help#logitech",
  title: "Logitech 125 Hz",
  section: "Guide",
  kind: "help",
  text: "Press Force 1000 Hz.",
  url: "https://medius.k4tech.net/guide/help#logitech",
};

const reply = (choice = "device", needsHuman = 0.1, docsAnswer = 0.85) => ({
  answers: {
    area: { type: "choice", choice, probabilities: {}, confidence: 0.9 },
    needs_human: { type: "noul", noul: needsHuman },
    docs_answer: { type: "noul", noul: docsAnswer },
  },
});

test("jevEndpoint accepts a base URL or the full systemone path", () => {
  expect(jevEndpoint("http://127.0.0.1:8017")).toBe("http://127.0.0.1:8017/v1/systemone");
  expect(jevEndpoint("http://127.0.0.1:8017///")).toBe("http://127.0.0.1:8017/v1/systemone");
  expect(jevEndpoint("https://jev.example/v1/systemone/")).toBe("https://jev.example/v1/systemone");
  expect(jevEndpoint("  ")).toBe("");
});

test("buildJevRequest asks for the area, whether a person is needed, and whether docs answer", () => {
  const req = buildJevRequest("my logitech mouse runs at 125hz", [doc]) as {
    state: { message: string; docs: { title: string; url: string; text: string }[] };
    questions: Record<string, { type: string; criteria?: Record<string, string> }>;
  };
  expect(req.state.message).toBe("my logitech mouse runs at 125hz");
  expect(req.state.docs).toEqual([{ title: doc.title, url: doc.url, text: doc.text }]);
  expect(req.questions.area!.type).toBe("choice");
  expect(Object.keys(req.questions.area!.criteria!)).toEqual(["flash", "device", "software", "safety", "purchase", "other"]);
  expect(req.questions.needs_human!.type).toBe("noul");
  expect(req.questions.docs_answer!.type).toBe("noul");

  const noDocs = buildJevRequest("hi", []) as { questions: Record<string, unknown> };
  expect(noDocs.questions.docs_answer).toBeUndefined();
});

test("readJevResponse reads calibrated probabilities and flags escalation", () => {
  expect(readJevResponse(reply("device", 0.1, 0.85), true)).toEqual({
    area: "device",
    areaConfidence: 0.9,
    docsAnswer: 0.85,
    needsHuman: 0.1,
    escalate: false,
  });
  expect(readJevResponse(reply("device", 0.8, 0.9), true)?.escalate).toBe(true);
  expect(readJevResponse(reply("device", 0.1, 0.2), true)?.escalate).toBe(true);
  expect(readJevResponse({ answers: { area: { choice: "nonsense", confidence: 0.5 }, needs_human: { noul: 0.1 } } }, false)).toEqual({
    area: "other",
    areaConfidence: 0.5,
    docsAnswer: null,
    needsHuman: 0.1,
    escalate: false,
  });
  expect(readJevResponse({ answers: {} }, true)).toBeNull();
  expect(readJevResponse({}, true)).toBeNull();
});

test("askJev sends the request with the optional bearer token and parses the reply", async () => {
  let sent: { url: string; init: RequestInit } | undefined;
  const fetchImpl = (async (url: string, init: RequestInit) => {
    sent = { url, init };
    return new Response(JSON.stringify(reply()), { status: 200 });
  }) as unknown as typeof fetch;
  const out = await askJev({ url: "http://jev.test:8017", apiKey: "secret", text: "q", docs: [doc], fetchImpl });
  expect(out?.area).toBe("device");
  expect(sent!.url).toBe("http://jev.test:8017/v1/systemone");
  expect((sent!.init.headers as Record<string, string>).authorization).toBe("Bearer secret");
  expect(JSON.parse(String(sent!.init.body)).state.message).toBe("q");
});

test("askJev returns null on a blank URL, network failure, HTTP error or bad JSON", async () => {
  expect(await askJev({ url: "", text: "q", docs: [] })).toBeNull();
  const call = (fetchImpl: typeof fetch) => askJev({ url: "http://jev", text: "q", docs: [doc], fetchImpl });
  expect(await call((async () => { throw new Error("down"); }) as unknown as typeof fetch)).toBeNull();
  expect(await call((async () => new Response("no", { status: 422 })) as unknown as typeof fetch)).toBeNull();
  expect(await call((async () => new Response("{", { status: 200 })) as unknown as typeof fetch)).toBeNull();
});
