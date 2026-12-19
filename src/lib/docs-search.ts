// Client for the site's general search API: POST {query, limit, kinds} and read the ranked
// docs back. A malformed row fails the whole lookup open so the bot never shows a false
// "no match"; an empty text is valid and the caller skips it before display.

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

export interface DocsSearchOutcome {
  // null means the search could not be reached, read or validated; [] is a valid no-match.
  docs: SearchDoc[] | null;
  helpUrl: string;
}

const FALLBACK_HELP = "https://medius.k4tech.net/guide/help";
const KINDS = new Set<SearchKind>(["help", "docs", "releases", "devices", "external"]);
const REQUEST_KINDS = ["help", "docs", "releases", "devices"];
const MAX_QUERY = 500;
const MAX_BODY = 2048;
const str = (v: unknown): v is string => typeof v === "string";
const httpUrl = (v: unknown): v is string => {
  if (!str(v)) return false;
  try {
    const u = new URL(v);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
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
  if (!httpUrl(r.url)) return null;
  return {
    path: r.path,
    title: r.title,
    kind: r.kind as SearchKind,
    section: r.section,
    crumb: r.crumb,
    caption: typeof r.caption === "string" ? r.caption : null,
    text: r.text,
    snippet: r.snippet,
    url: r.url,
  };
}

// Discord messages can run well past the search endpoint's 500-character query and 2 KB
// body limits; clip the query and body here so a long message still gets a search.
function requestBody(raw: string, limit: number): string {
  const text = raw.trim().replace(/\s+/g, " ");
  let clipped = "";
  for (const ch of text) {
    if (clipped.length + ch.length > MAX_QUERY) break;
    clipped += ch;
  }
  const chars = [...clipped.trim()];
  let body = JSON.stringify({ query: chars.join(""), limit, kinds: REQUEST_KINDS });
  while (chars.length > 0 && new TextEncoder().encode(body).byteLength > MAX_BODY) {
    chars.pop();
    body = JSON.stringify({ query: chars.join("").trim(), limit, kinds: REQUEST_KINDS });
  }
  return body;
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
  const body = requestBody(opts.query, opts.limit);
  if (JSON.parse(body).query === "") return { docs: [], helpUrl: fallback.helpUrl };
  const fetchFn = opts.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await fetchFn(opts.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 5000),
    });
  } catch {
    return fallback;
  }
  if (!res.ok) return fallback;
  let raw: unknown;
  try {
    raw = await res.json();
  } catch {
    return fallback;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fallback;
  const b = raw as { results?: unknown; helpUrl?: unknown };
  if (!Array.isArray(b.results)) return fallback;
  if (b.helpUrl !== undefined && !httpUrl(b.helpUrl)) return fallback;
  const helpUrl = typeof b.helpUrl === "string" ? b.helpUrl : fallback.helpUrl;
  const docs = b.results.map(readDoc);
  if (docs.some((d) => d === null)) return fallback;
  return { docs: (docs as SearchDoc[]).slice(0, opts.limit), helpUrl };
}
