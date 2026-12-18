import type { Env } from "../core/env";
import type { BotDatabase } from "../db/index";
import type { ConfigService } from "../lib/config";
import type { Logger } from "./logger";

export interface AppContext {
  db: BotDatabase;
  logger: Logger;
  env: Env;
  config: ConfigService;
  // Tests inject a stub fetch; production uses the global one.
  fetch?: typeof fetch;
}
