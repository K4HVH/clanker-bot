import { type BotDatabase, many, run } from "../db/index";

// Aggregate counters for the support assistant. Keys are doc paths, areas or an empty
// string for totals; nothing here names a member.

export function bumpSupportStat(db: BotDatabase, guildId: string, metric: string, key = ""): void {
  run(
    db,
    `INSERT INTO support_stats (guild_id, metric, key, count) VALUES (?, ?, ?, 1)
     ON CONFLICT (guild_id, metric, key) DO UPDATE SET count = count + 1`,
    guildId,
    metric,
    key,
  );
}

export function getSupportStats(
  db: BotDatabase,
  guildId: string,
): { metric: string; key: string; count: number }[] {
  return many<{ metric: string; key: string; count: number }>(
    db,
    "SELECT metric, key, count FROM support_stats WHERE guild_id = ? ORDER BY metric, key",
    guildId,
  );
}
