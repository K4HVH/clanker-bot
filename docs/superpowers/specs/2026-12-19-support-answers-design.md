# Support answers and ticket flow rework

Date: 2026-12-19. Repos: clanker-bot and medius-docs.

## Intent

Deflect documentation-level questions before they become tickets, without replacing the
intelligence check. The description is collected first, looked up against the docs site,
and shown with a **This solved it** / **Still need help** choice. Only **Still need help**
reaches the check and the ticket, which carries the docs already shown so staff do not
repeat them.

## Flow

1. **Open Ticket** checks the per-user quota, then shows the description modal.
2. The modal submission validates the minimum words and calls the site's support search.
   With the assistant off, or when the search endpoint is unreachable, it falls straight
   through to the check. When the search answers, even with no matches, it shows the docs
   screen.
3. **This solved it** records the click and opens no ticket. **Still need help** checks the
   quota, runs the intelligence check, and opens the ticket with the description and the
   shown docs in the opener embed and the mod-log `Docs shown` field.
4. `/ask question` uses the same search and screen directly as an ephemeral reply.
5. `/ticket open` follows the same description-first path for members; staff opening for
   another member bypass it as before.

## Support assistant

- `src/lib/support.ts` posts `{query, limit}` to `support_search_url` and validates the
  result docs. A network, HTTP or malformed reply returns `docs: null`; a valid empty list
  returns `[]`.
- `src/lib/jev.ts` calls the jevos server (`/v1/systemone`, local or the k4server tunnel) with a choice question for
  the area (`flash`, `device`, `software`, `safety`, `purchase`, `other`) and noul
  questions for `needs_human` and, when docs were retrieved, `docs_answer`. It reads the
  returned choice, confidence and probabilities; any failure returns null and the docs
  screen still works.
- `src/modules/tickets/support-flow.ts` owns the in-memory pending prompts (15-minute TTL,
  swept by the existing five-minute scan, cleared by `/mod forget`), the embed and button
  rendering, `/ask`, and the two button handlers.
- `support_stats` stores aggregate counters only: `ask`, `ticket_prompt`, `solved`,
  `continued`, `area`, `jev_escalate`, `search_error`, `jev_error`. No member ID or message text.
- New config under `Support Assistant`: `support_assist_enabled` (off by default),
  `support_search_url`, `support_jev_url`, `support_answer_count` (1 to 5, default 3).
  Optional `JEV_API_KEY` in the environment sends a bearer token to jevos.

## Ticket check changes

- `CheckQuestion` gains `explain`; every generator supplies a one-line explanation of the
  correct answer. A failed check shows the correct answer and explanation for each missed
  question, plus any docs shown before the check.
- `seq` and `set-overlap` are marked hard. `buildQuiz` allows at most one hard family per
  quiz; every other family remains in the pool. `set-overlap` asks "How many ... both?"
  in plain words.
- `ticket_check_family_stats` records one correct/total count per generator for each
  finished run (pass, fail or timeout), with no member ID. `/ticket stats` shows the table
  to staff. The failure mod-log keeps its existing fields.

## Site side (medius-docs)

- `POST /api/support/search` (`server/support.ts`) runs the live site searcher over the
  built plus live entries. Results exclude other sites; Help anchors return the first line
  of the entry (the answer) and the absolute URL; other entries return the matching
  sentence. Body max 2 KB, query max 500 chars, limit 1 to 10, `cache-control: no-store`.
- Help gains four answers: installing or flashing Medius, whether a cheat or other
  software supports Medius, ban risk, and changing the serial number or USB descriptors.
  The mouse-and-keyboard answer names the USB hub limit. Search keywords cover the new
  anchors and the words tickets used (125 Hz, blurred, EAC, hub, serial, and so on).
- The privacy page notes that `/ask` and the ticket docs screen send the description to
  the site's search, which does not store the request.

## Configuration

Medius spec sets `support_assist_enabled: true`, the search URL, the jevos tunnel URL
`https://jev.k4tech.net` (the jevos stack on k4server, bearer-protected) and the answer count. The
`help.md` post mentions `/ask`. Running `/server plan` and Apply writes the settings.

## Limits

- No local generative model is wired in this pass. jevos classifies and decides only.
- The search endpoint is unauthenticated like the other read-only site endpoints, bounded
  by a 2 KB body and a 500-character query.
- In-memory prompts are lost on restart; their buttons then show the expired notice.
