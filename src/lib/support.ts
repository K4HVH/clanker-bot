// The site's support search client: POST a problem description, get ranked docs back.
// The endpoint is the medius-docs server (server/support.ts); a failed call returns null
// so the ticket flow can carry on without docs instead of blocking support.

export interface SupportDoc {
  path: string;
  title: string;
  section: string;
  kind: "help" | "page" | "section" | "anchor" | "panel" | "release" | "device" | "other";
  text: string;
  url: string;
}

export interface SupportSearchOutcome {
  // null means the search could not be reached or read; [] means it answered with no match.
  docs: SupportDoc[] | null;
  helpUrl: string;
}

const FALLBACK_HELP = "https://medius.k4tech.net/guide/help";

const str = (v: unknown): v is string => typeof v === "string";

export function helpUrlFor(searchUrl: string): string {
  try {
    const u = new URL(searchUrl);
    return `${u.origin}/guide/help`;
  } catch {
    return FALLBACK_HELP;
  }
}

const KINDS = new Set<SupportDoc["kind"]>([
  "help",
  "page",
  "section",
  "anchor",
  "panel",
  "release",
  "device",
  "other",
]);

function readDoc(raw: unknown): SupportDoc | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (!str(r.path) || !r.path.startsWith("/")) return null;
  if (!str(r.title) || !r.title.trim()) return null;
  if (!str(r.text) || !r.text.trim()) return null;
  if (!str(r.section) || !r.section.trim()) return null;
  if (!str(r.kind) || !KINDS.has(r.kind as SupportDoc["kind"]) || r.kind === "other") return null;
  if (!str(r.url) || !r.url.trim()) return null;
  try {
    const u = new URL(r.url);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  } catch {
    return null;
  }
  return {
    path: r.path,
    title: r.title,
    section: r.section,
    kind: r.kind as SupportDoc["kind"],
    text: r.text,
    url: r.url,
  };
}

export async function searchSupportDocs(opts: {
  url: string;
  query: string;
  limit: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<SupportSearchOutcome> {
  const fallback = { docs: null, helpUrl: helpUrlFor(opts.url) };
  if (!opts.url) return fallback;
  const fetchFn = opts.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await fetchFn(opts.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ query: opts.query, limit: opts.limit }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 5000),
    });
  } catch {
    return fallback;
  }
  if (!res.ok) return fallback;
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return fallback;
  }
  if (!body || typeof body !== "object") return fallback;
  const b = body as { results?: unknown; helpUrl?: unknown };
  if (!Array.isArray(b.results)) return fallback;
  const helpUrl = str(b.helpUrl) && b.helpUrl.length > 0 ? b.helpUrl : fallback.helpUrl;
  const docs = b.results.map(readDoc);
  // A malformed row means the reply doesn't match the endpoint this bot expects; fail
  // open like a bad response rather than show a false "no match".
  if (docs.some((d) => d === null)) return fallback;
  return { docs: (docs as SupportDoc[]).slice(0, opts.limit), helpUrl };
}
