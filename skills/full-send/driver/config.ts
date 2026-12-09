import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type StopOutcome, TO_STOP_OUTCOME } from "./stop.ts";

export interface GitHubAppConfig {
  readonly appId?: string;
  readonly installationId?: string;
  readonly privateKeyPath?: string;
}

export interface DriverConfig {
  readonly configPath: string;
  readonly lockedRepos: ReadonlyArray<string>;
  readonly githubApp?: GitHubAppConfig;
}

export class DriverConfigError extends Error {
  readonly configPath: string;
  constructor(message: string, configPath: string) {
    super(message);
    this.name = "DriverConfigError";
    this.configPath = configPath;
  }

  [TO_STOP_OUTCOME](stage: Parameters<NonNullable<StopOutcome["stage"] extends never ? never : (s: any) => StopOutcome>>[0]): StopOutcome {
    return {
      stage,
      stopReason: "locked_app_config_invalid",
      question: `${this.message} Fix the driver config and run \`fullsend resume <run-id>\`.`,
    };
  }
}

export function resolveDriverConfigPath(env: Record<string, string | undefined> = process.env): string {
  const override = env.FULLSEND_CONFIG_PATH?.trim();
  if (override) return override;
  const home = env.HOME?.trim() || homedir();
  return join(home, ".config", "tstack-fullsend", "config.json");
}

export function defaultAppPrivateKeyPath(env: Record<string, string | undefined> = process.env): string {
  const home = env.HOME?.trim() || homedir();
  return join(home, ".config", "fullsend", "fullsend-gate.private-key.pem");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseOptionalStringField(
  obj: Record<string, unknown>,
  field: string,
  configPath: string,
): string | undefined {
  if (!(field in obj) || obj[field] === undefined) return undefined;
  const val = obj[field];
  if (typeof val !== "string" || !val.trim()) {
    throw new DriverConfigError(
      `Invalid driver config at '${configPath}': githubApp.${field} must be a non-empty string.`,
      configPath,
    );
  }
  return val.trim();
}

export function loadDriverConfig(env: Record<string, string | undefined> = process.env): DriverConfig {
  const configPath = resolveDriverConfigPath(env);
  let lockedRepos: string[] = [];
  let fileApp: GitHubAppConfig | undefined;

  if (existsSync(configPath)) {
    let rawText: string;
    try {
      rawText = readFileSync(configPath, "utf8");
    } catch (err) {
      throw new DriverConfigError(
        `Unable to read driver config at '${configPath}': ${err instanceof Error ? err.message : String(err)}`,
        configPath,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      throw new DriverConfigError(
        `Invalid JSON in driver config at '${configPath}': ${err instanceof Error ? err.message : String(err)}`,
        configPath,
      );
    }

    if (!isPlainObject(parsed)) {
      throw new DriverConfigError(
        `Invalid driver config at '${configPath}': root value must be a JSON object.`,
        configPath,
      );
    }

    if ("lockedRepos" in parsed && parsed.lockedRepos !== undefined) {
      if (!Array.isArray(parsed.lockedRepos)) {
        throw new DriverConfigError(
          `Invalid driver config at '${configPath}': 'lockedRepos' must be an array of "owner/repo" strings.`,
          configPath,
        );
      }
      for (const entry of parsed.lockedRepos) {
        if (typeof entry !== "string" || !entry.trim()) {
          throw new DriverConfigError(
            `Invalid driver config at '${configPath}': every entry in 'lockedRepos' must be a non-empty string.`,
            configPath,
          );
        }
        lockedRepos.push(entry.trim());
      }
    }

    if ("githubApp" in parsed && parsed.githubApp !== undefined) {
      if (!isPlainObject(parsed.githubApp)) {
        throw new DriverConfigError(
          `Invalid driver config at '${configPath}': 'githubApp' must be a JSON object.`,
          configPath,
        );
      }
      const appId = parseOptionalStringField(parsed.githubApp, "appId", configPath);
      const installationId = parseOptionalStringField(parsed.githubApp, "installationId", configPath);
      const privateKeyPath = parseOptionalStringField(parsed.githubApp, "privateKeyPath", configPath);
      if (appId !== undefined || installationId !== undefined || privateKeyPath !== undefined) {
        fileApp = {
          ...(appId !== undefined ? { appId } : {}),
          ...(installationId !== undefined ? { installationId } : {}),
          ...(privateKeyPath !== undefined ? { privateKeyPath } : {}),
        };
      }
    }
  }

  const envAppId = env.FULLSEND_GITHUB_APP_ID?.trim() || undefined;
  const envInstallationId = env.FULLSEND_GITHUB_APP_INSTALLATION_ID?.trim() || undefined;
  const envPrivateKeyPath = env.FULLSEND_GITHUB_APP_PRIVATE_KEY_PATH?.trim() || undefined;

  const mergedAppId = envAppId ?? fileApp?.appId;
  const mergedInstallationId = envInstallationId ?? fileApp?.installationId;
  // With an App ID configured, the key defaults to the standard location outside every repo.
  const mergedPrivateKeyPath =
    envPrivateKeyPath ?? fileApp?.privateKeyPath ?? (mergedAppId !== undefined ? defaultAppPrivateKeyPath(env) : undefined);

  const githubApp: GitHubAppConfig | undefined =
    mergedAppId !== undefined || mergedInstallationId !== undefined || mergedPrivateKeyPath !== undefined
      ? {
          ...(mergedAppId !== undefined ? { appId: mergedAppId } : {}),
          ...(mergedInstallationId !== undefined ? { installationId: mergedInstallationId } : {}),
          ...(mergedPrivateKeyPath !== undefined ? { privateKeyPath: mergedPrivateKeyPath } : {}),
        }
      : undefined;

  return {
    configPath,
    lockedRepos,
    ...(githubApp ? { githubApp } : {}),
  };
}

export function isRepoLocked(config: DriverConfig, repo: string): boolean {
  const target = repo.trim().toLowerCase();
  if (!target) return false;
  return config.lockedRepos.some((entry) => entry.trim().toLowerCase() === target);
}
