# Support answers and ticket flow rework plan

1. Site: add Help answers and search keywords; add `server/support.ts` POST endpoint and
   wire it into `serve.ts`; add unit tests; update the privacy page; rebuild the search
   index and run the site tests.
2. Bot data: add `support_stats` and `ticket_check_family_stats` tables and query helpers.
3. Bot libraries: add the support search client and Jev client with unit tests.
4. Ticket check: add per-question explanations, hard-family cap, set-overlap wording and
   aggregate family results; add tests for explanations, cap and stats.
5. Ticket flow: extract `open.ts` to accept docs/area context; add `support-flow.ts` for
   pending prompts, `/ask` and the docs screen; make description first; route through the
   check; carry context into the ticket and failure screen; add the `/ask` module and
   `/ticket stats`; update server spec and help post.
6. Verify: typecheck, full bot tests, full site tests and full site build; review the diff;
   commit and push both repos.
