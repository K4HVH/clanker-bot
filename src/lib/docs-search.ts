// Client for the site's docs APIs: /api/search searches all entries; /api/answer
// reranks Help answers with the cross-encoder. A malformed row fails the whole lookup
// open so the bot never shows a false "no match"; an empty text is valid and the caller
// skips it before display.

export type SearchKind = "help" | "docs" | "releases" | "devices" | "external";

export interface SearchDoc {
  path: string;
  title: string;
  kind: SearchKind;
  section: string;
  crumb: string;
  caption: string | null;
  text: string;
  snippet: string;
  url: string;
}

export interface AnswerDoc extends SearchDoc {
  score: number;
}

export interface DocsSearchOutcome {
  // null means the search could not be reached, read or validated; [] is a valid no-match.
  docs: SearchDoc[] | null;
  helpUrl: string;
}

export interface AnswerOutcome {
  // null means the answer endpoint could not be reached, read or validated.
  docs: AnswerDoc[] | null;
  confident: boolean;
  helpUrl: string;
}

const FALLBACK_HELP = "https://medius.k4tech.net/guide/help";
const KINDS = new Set<SearchKind>(["help", "docs", "releases", "devices", "external"]);
const REQUEST_KINDS = ["help", "docs", "releases", "devices"];
const MAX_QUERY = 500;
const MAX_BODY = 2048;
const str = (v: unknown): v is string => typeof v === "string";
const UNSAFE_URL = /[\u0000-\u0020\u007f()\\[\]<>"]/;
const httpUrl = (v: unknown): string | null => {
  if (!str(v) || UNSAFE_URL.test(v)) return null;
  try {
    const u = new URL(v);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
};

export function helpUrlFor(searchUrl: string): string {
  try {
    return `${new URL(searchUrl).origin}/guide/help`;
  } catch {
    return FALLBACK_HELP;
  }
}

function readDoc(raw: unknown): SearchDoc | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (!str(r.path) || !r.path.startsWith("/")) return null;
  if (!str(r.title) || !r.title.trim()) return null;
  if (!str(r.kind) || !KINDS.has(r.kind as SearchKind) || r.kind === "external") return null;
  if (!str(r.section) || !r.section.trim()) return null;
  if (!str(r.crumb)) return null;
  if (r.caption !== null && r.caption !== undefined && typeof r.caption !== "string") return null;
  if (!str(r.text)) return null;
  if (!str(r.snippet)) return null;
  const url = httpUrl(r.url);
  if (!url) return null;
  return {
    path: r.path,
    title: r.title,
    kind: r.kind as SearchKind,
    section: r.section,
    crumb: r.crumb,
    caption: typeof r.caption === "string" ? r.caption : null,
    text: r.text,
    snippet: r.snippet,
    url,
  };
}

function readAnswerDoc(raw: unknown): AnswerDoc | null {
  const doc = readDoc(raw);
  if (!doc || doc.kind !== "help") return null;
  const score = (raw as Record<string, unknown>).score;
  if (typeof score !== "number" || !Number.isFinite(score)) return null;
  return { ...doc, score };
}

// Discord messages can run well past the endpoints' 500-character query and 2 KB body
// limits; clip the query and body here so a long message still gets a search.
function requestBody(raw: string, fields: Record<string, unknown>): string {
  const text = raw.trim().replace(/\s+/g, " ");
  let clipped = "";
  for (const ch of text) {
    if (clipped.length + ch.length > MAX_QUERY) break;
    clipped += ch;
  }
  const chars = [...clipped.trim()];
  let body = JSON.stringify({ query: chars.join(""), ...fields });
  while (chars.length > 0 && new TextEncoder().encode(body).byteLength > MAX_BODY) {
    chars.pop();
    body = JSON.stringify({ query: chars.join("").trim(), ...fields });
  }
  return body;
}

const DEFAULT_TIMEOUT_MS = 5000;
const ANSWER_TIMEOUT_MS = 15_000;

async function postJson(
  opts: { url: string; body: string; fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<unknown | null> {
  const fetchFn = opts.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await fetchFn(opts.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: opts.body,
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  try {
    return await res.json();
  } catch {
    return null;
  }
}

export async function searchDocs(opts: {
  url: string;
  query: string;
  limit: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<DocsSearchOutcome> {
  const fallback = { docs: null, helpUrl: helpUrlFor(opts.url) };
  if (!opts.url) return fallback;
  const body = requestBody(opts.query, { limit: opts.limit, kinds: REQUEST_KINDS });
  if (JSON.parse(body).query === "") return { docs: [], helpUrl: fallback.helpUrl };
  const raw = await postJson({ url: opts.url, body, fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fallback;
  const b = raw as { results?: unknown; helpUrl?: unknown };
  if (!Array.isArray(b.results)) return fallback;
  let helpUrl = fallback.helpUrl;
  if (b.helpUrl !== undefined) {
    const valid = httpUrl(b.helpUrl);
    if (!valid) return fallback;
    helpUrl = valid;
  }
  const docs = b.results.map(readDoc);
  if (docs.some((d) => d === null)) return fallback;
  return { docs: (docs as SearchDoc[]).slice(0, opts.limit), helpUrl };
}

export async function askDocs(opts: {
  url: string;
  query: string;
  limit: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<AnswerOutcome> {
  const fallback = { docs: null, confident: false, helpUrl: helpUrlFor(opts.url) };
  if (!opts.url) return fallback;
  const body = requestBody(opts.query, { limit: opts.limit });
  if (JSON.parse(body).query === "") return { docs: [], confident: false, helpUrl: fallback.helpUrl };
  const raw = await postJson({ url: opts.url, body, fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs ?? ANSWER_TIMEOUT_MS });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fallback;
  const b = raw as { results?: unknown; helpUrl?: unknown; confident?: unknown };
  if (!Array.isArray(b.results) || typeof b.confident !== "boolean") return fallback;
  let helpUrl = fallback.helpUrl;
  if (b.helpUrl !== undefined) {
    const valid = httpUrl(b.helpUrl);
    if (!valid) return fallback;
    helpUrl = valid;
  }
  const docs = b.results.map(readAnswerDoc);
  if (docs.some((d) => d === null)) return fallback;
  return { docs: (docs as AnswerDoc[]).slice(0, opts.limit), confident: b.confident, helpUrl };
}
