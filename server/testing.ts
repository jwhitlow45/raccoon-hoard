import pg from "pg";
import { loadConfig, type Config } from "./config.ts";

/**
 * What the unit tests share: a development config and a pool that can
 * never connect (port 1 refuses at once), for tests that build the app but
 * need no database. Its URL holds a canary password, which no log line may
 * show.
 */
export const DEAD_DATABASE_PASSWORD = "canary-db-password-5d1f";

export function testConfig(env: NodeJS.ProcessEnv = {}): Config {
  return loadConfig({ NODE_ENV: "development", DATABASE_URL: `postgres://hoard:${DEAD_DATABASE_PASSWORD}@127.0.0.1:1/hoard`, ...env });
}

export function deadPool(): pg.Pool {
  return new pg.Pool({ connectionString: `postgres://hoard:${DEAD_DATABASE_PASSWORD}@127.0.0.1:1/hoard`, connectionTimeoutMillis: 1_000 });
}

/** Every line the app logged, as written. */
export class LogCapture {
  readonly lines: string[] = [];
  write(line: string): void {
    this.lines.push(line);
  }
  get text(): string {
    return this.lines.join("");
  }
  /** Each line as the JSON object pino wrote. */
  entries(): Record<string, unknown>[] {
    return this.text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  }
}
