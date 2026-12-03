import { sha256Bytes } from "./journal.ts";

export interface FileIssueInput {
  readonly runId: string;
  readonly transitionId: string;
  readonly repo: string;
  readonly title: string;
  readonly requestBytes: Uint8Array;
  readonly requestSha256: string;
}

export interface CreatedIssueRef {
  readonly number: number;
  readonly url: string;
}

export interface FiledIssue {
  readonly number: number;
  readonly url: string;
  readonly createdAt: string;
  readonly repo: string;
  readonly bodySha256: string;
}

export interface IssueFiler {
  fileRequestIssue(input: FileIssueInput): Promise<FiledIssue>;
  createRequestIssue?(input: FileIssueInput): Promise<CreatedIssueRef>;
  verifyRequestIssue?(query: {
    readonly repo: string;
    readonly number: number;
    readonly requestBytes: Uint8Array;
    readonly requestSha256: string;
  }): Promise<FiledIssue>;
  findExistingIssue?(query: {
    readonly runId: string;
    readonly transitionId: string;
    readonly repo: string;
    readonly requestBytes: Uint8Array;
    readonly requestSha256: string;
  }): Promise<FiledIssue | null>;
}

export interface GhCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type GhRunner = (args: ReadonlyArray<string>, stdin?: Uint8Array) => GhCommandResult;

function defaultGhRunner(ghBin: string): GhRunner {
  return (args, stdin) => {
    const proc = Bun.spawnSync([ghBin, ...args], {
      stdin: stdin ? Buffer.from(stdin) : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      exitCode: proc.exitCode,
      stdout: proc.stdout.toString("utf8"),
      stderr: proc.stderr.toString("utf8"),
    };
  };
}

export function formatRequestIssueTitle(runId: string, requestBytes: Uint8Array): string {
  const text = Buffer.from(requestBytes).toString("utf8");
  const firstLine =
    text
      .split(/\r?\n/u)
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? "full-send request";
  const summary = firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine;
  return `[fullsend:${runId}] ${summary}`;
}

export function parseGitHubRepoSlug(remoteUrl: string): string {
  const trimmed = remoteUrl.trim().replace(/\.git$/u, "");
  const httpsMatch = trimmed.match(/^https?:\/\/[^/]+\/([^/]+\/[^/]+)$/u);
  if (httpsMatch) return httpsMatch[1]!;
  const sshMatch = trimmed.match(/^[^@]+@[^:]+:([^/]+\/[^/]+)$/u);
  if (sshMatch) return sshMatch[1]!;
  throw new Error(`Could not parse GitHub owner/repo from remote URL '${remoteUrl}'.`);
}

export function resolveRepoSlugFromGit(repoRoot: string): string {
  const proc = Bun.spawnSync(["git", "-C", repoRoot, "remote", "get-url", "origin"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git remote get-url origin failed in '${repoRoot}': ${proc.stderr.toString("utf8").trim()}`);
  }
  return parseGitHubRepoSlug(proc.stdout.toString("utf8"));
}

export function resolveBaseShaFromGit(repoRoot: string): string {
  const proc = Bun.spawnSync(["git", "-C", repoRoot, "rev-parse", "HEAD"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git rev-parse HEAD failed in '${repoRoot}': ${proc.stderr.toString("utf8").trim()}`);
  }
  return proc.stdout.toString("utf8").trim();
}

function parseIssueNumberFromUrl(url: string): number {
  const m = url.trim().match(/\/issues\/(\d+)(?:[/?#]|$)/u);
  if (!m) throw new Error(`Could not parse issue number from URL '${url}'.`);
  return Number.parseInt(m[1]!, 10);
}

function verifyVerbatimBody(body: string, expectedBytes: Uint8Array, expectedSha256: string): string {
  const actualBytes = Buffer.from(body, "utf8");
  const actualSha = sha256Bytes(actualBytes);
  if (actualSha !== expectedSha256 || !Buffer.from(expectedBytes).equals(actualBytes)) {
    throw new Error(
      `Filed issue body mismatch: expected sha256 ${expectedSha256}, observed ${actualSha}.`,
    );
  }
  return actualSha;
}

export class GhIssueFiler implements IssueFiler {
  private readonly runGh: GhRunner;

  constructor(opts?: { readonly ghBin?: string; readonly runGh?: GhRunner }) {
    const ghBin = opts?.ghBin?.trim() || process.env.TSTACK_GH?.trim() || "gh";
    this.runGh = opts?.runGh ?? defaultGhRunner(ghBin);
  }

  // Uses the repository's direct issue listing (without --search) so reconciliation
  // does not depend on GitHub's eventually-consistent search index.
  async findExistingIssue(query: {
    readonly runId: string;
    readonly transitionId: string;
    readonly repo: string;
    readonly requestBytes: Uint8Array;
    readonly requestSha256: string;
  }): Promise<FiledIssue | null> {
    const prefix = `[fullsend:${query.runId}]`;
    const res = this.runGh([
      "issue",
      "list",
      "--repo",
      query.repo,
      "--state",
      "all",
      "--json",
      "number,url,title,body,createdAt",
      "--limit",
      "100",
    ]);
    if (res.exitCode !== 0) {
      throw new Error(
        `gh issue list failed while checking existing issue (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`,
      );
    }
    let items: unknown;
    try {
      items = JSON.parse(res.stdout);
    } catch {
      throw new Error("gh issue list returned non-JSON output while reconciling existing issue.");
    }
    if (!Array.isArray(items)) {
      throw new Error("gh issue list returned non-array JSON while reconciling existing issue.");
    }
    for (const item of items) {
      if (typeof item !== "object" || item === null) continue;
      const obj = item as { number?: unknown; url?: unknown; title?: unknown; body?: unknown; createdAt?: unknown };
      if (
        typeof obj.number === "number" &&
        typeof obj.url === "string" &&
        typeof obj.title === "string" &&
        obj.title.startsWith(prefix) &&
        typeof obj.body === "string" &&
        typeof obj.createdAt === "string"
      ) {
        const bodySha256 = verifyVerbatimBody(obj.body, query.requestBytes, query.requestSha256);
        return {
          number: obj.number,
          url: obj.url,
          createdAt: obj.createdAt,
          repo: query.repo,
          bodySha256,
        };
      }
    }
    return null;
  }

  async createRequestIssue(input: FileIssueInput): Promise<CreatedIssueRef> {
    const createRes = this.runGh(
      ["issue", "create", "--repo", input.repo, "--title", input.title, "--body-file", "-"],
      input.requestBytes,
    );
    if (createRes.exitCode !== 0) {
      throw new Error(
        `gh issue create failed (exit ${createRes.exitCode}): ${(createRes.stderr || createRes.stdout).trim()}`,
      );
    }
    const createdUrl = createRes.stdout
      .trim()
      .split(/\r?\n/u)
      .map((l) => l.trim())
      .filter(Boolean)
      .at(-1);
    if (!createdUrl) {
      throw new Error("gh issue create returned empty output.");
    }
    return {
      number: parseIssueNumberFromUrl(createdUrl),
      url: createdUrl,
    };
  }

  async verifyRequestIssue(query: {
    readonly repo: string;
    readonly number: number;
    readonly requestBytes: Uint8Array;
    readonly requestSha256: string;
  }): Promise<FiledIssue> {
    const viewRes = this.runGh([
      "issue",
      "view",
      String(query.number),
      "--repo",
      query.repo,
      "--json",
      "number,url,body,createdAt",
    ]);
    if (viewRes.exitCode !== 0) {
      throw new Error(
        `gh issue view #${query.number} failed (exit ${viewRes.exitCode}): ${(viewRes.stderr || viewRes.stdout).trim()}`,
      );
    }
    const viewed = JSON.parse(viewRes.stdout) as {
      number?: number;
      url?: string;
      body?: string;
      createdAt?: string;
    };
    if (
      typeof viewed.number !== "number" ||
      typeof viewed.url !== "string" ||
      typeof viewed.body !== "string" ||
      typeof viewed.createdAt !== "string"
    ) {
      throw new Error(`gh issue view #${query.number} returned incomplete metadata.`);
    }
    const bodySha256 = verifyVerbatimBody(viewed.body, query.requestBytes, query.requestSha256);
    return {
      number: viewed.number,
      url: viewed.url,
      createdAt: viewed.createdAt,
      repo: query.repo,
      bodySha256,
    };
  }

  async fileRequestIssue(input: FileIssueInput): Promise<FiledIssue> {
    const created = await this.createRequestIssue(input);
    return this.verifyRequestIssue({
      repo: input.repo,
      number: created.number,
      requestBytes: input.requestBytes,
      requestSha256: input.requestSha256,
    });
  }
}
