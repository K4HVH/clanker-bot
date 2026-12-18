// Client for the jevos decision server (TypeSafe's System One wire format). It returns
// a typed area, how well the docs answer the problem, and whether a person is needed;
// failure falls back to null and never blocks the ticket flow.

import type { SupportDoc } from "./support";

export const SUPPORT_AREAS = ["flash", "device", "software", "safety", "purchase", "other"] as const;
export type SupportArea = (typeof SUPPORT_AREAS)[number];

export interface JevDecision {
  area: SupportArea;
  areaConfidence: number;
  /** Probability the retrieved docs answer the question; null when no docs were sent. */
  docsAnswer: number | null;
  /** Probability a person is needed. */
  needsHuman: number;
  /** needsHuman is high or the docs are unlikely to answer it. */
  escalate: boolean;
}

const AREA_CRITERIA: Record<SupportArea, string> = {
  flash: "installing, flashing, updating or reverting firmware, or a box the dashboard cannot see",
  device: "a mouse or keyboard not detected, not working, scroll, polling rate, latency, or compatibility",
  software: "software, a script or a cheat integrating with Medius, the protocol, API, libraries or bindings",
  safety: "bans, anti-cheat, undetected or private firmware, account safety",
  purchase: "buying, prices, preorders, shipping or the Medius M1 box",
  other: "anything else, including feature requests, sales and moderation questions",
};

const str = (v: unknown): v is string => typeof v === "string";
const probability = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : null;

export function jevEndpoint(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  return trimmed.endsWith("/v1/systemone") ? trimmed : `${trimmed}/v1/systemone`;
}

export function buildJevRequest(text: string, docs: SupportDoc[]): Record<string, unknown> {
  const state = {
    message: text,
    docs: docs.map((d) => ({ title: d.title, url: d.url, text: d.text.slice(0, 800) })),
  };
  const questions: Record<string, unknown> = {
    area: {
      type: "choice",
      instructions: "Which area does this support message belong to?",
      criteria: AREA_CRITERIA,
    },
    needs_human: {
      type: "noul",
      instructions:
        "Does this message need a person rather than the documentation? Answer yes for a specific device or firmware bug needing logs, a ban or account question, a purchase or private build, a feature request, or an issue the docs do not cover.",
    },
  };
  if (docs.length > 0) {
    questions.docs_answer = {
      type: "noul",
      instructions:
        "Do the documentation excerpts in state.docs directly answer the user's question well enough that they do not need a person?",
    };
  }
  return { model: "jev-latest", state, questions };
}

export function readJevResponse(body: unknown, sentDocs: boolean): JevDecision | null {
  if (!body || typeof body !== "object") return null;
  const answers = (body as { answers?: unknown }).answers;
  if (!answers || typeof answers !== "object") return null;
  const a = answers as Record<string, unknown>;
  const areaRaw = a.area;
  if (!areaRaw || typeof areaRaw !== "object") return null;
  const areaAns = areaRaw as Record<string, unknown>;
  const area = str(areaAns.choice) && (SUPPORT_AREAS as readonly string[]).includes(areaAns.choice)
    ? (areaAns.choice as SupportArea)
    : "other";
  const areaConfidence = probability(areaAns.confidence) ?? 0;
  const needsRaw = a.needs_human;
  if (!needsRaw || typeof needsRaw !== "object") return null;
  const needsHuman = probability((needsRaw as Record<string, unknown>).noul);
  if (needsHuman === null) return null;
  let docsAnswer: number | null = null;
  if (sentDocs) {
    const docsRaw = a.docs_answer;
    if (!docsRaw || typeof docsRaw !== "object") return null;
    docsAnswer = probability((docsRaw as Record<string, unknown>).noul);
    if (docsAnswer === null) return null;
  }
  return {
    area,
    areaConfidence,
    docsAnswer,
    needsHuman,
    escalate: needsHuman >= 0.5 || (docsAnswer !== null && docsAnswer < 0.5),
  };
}

export async function askJev(opts: {
  url: string;
  apiKey?: string;
  text: string;
  docs: SupportDoc[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<JevDecision | null> {
  const endpoint = jevEndpoint(opts.url);
  if (!endpoint) return null;
  const fetchFn = opts.fetchImpl ?? fetch;
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
  if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`;
  let res: Response;
  try {
    res = await fetchFn(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(buildJevRequest(opts.text, opts.docs)),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 5000),
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  try {
    return readJevResponse(await res.json(), opts.docs.length > 0);
  } catch {
    return null;
  }
}
