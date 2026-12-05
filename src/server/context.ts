import type { Config } from "./config.js";
import type { NextcloudClient } from "./nextcloud/client.js";

/** What every tool module receives. One context per process; the client caches lookups. */
export interface ToolContext {
  client: NextcloudClient;
  config: Config;
}
