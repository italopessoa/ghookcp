import { createHmac } from "node:crypto";

const HUB_URL = (process.env.GH_HUB_URL ?? "http://127.0.0.1:8788").replace(/\/+$/, "");
const SECRET = process.env.GITHUB_WEBHOOK_SECRET ?? "";

function getArg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : undefined;
}

function detectRepo(): string {
  try {
    const proc = Bun.spawnSync(["git", "remote", "get-url", "origin"], {
      cwd: process.cwd(),
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode === 0) {
      const m = proc.stdout
        .toString()
        .trim()
        .replace(/\.git$/, "")
        .match(/github\.com[:/]([^/]+\/[^/]+)$/);
      if (m) return m[1];
    }
  } catch {
    // ignore
  }
  return "acme/demo-repo";
}

function detectActor(): string {
  if (process.env.GH_ACTOR?.trim()) return process.env.GH_ACTOR.trim();
  try {
    const proc = Bun.spawnSync(["gh", "api", "user", "--jq", ".login"], {
      cwd: process.cwd(),
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode === 0 && proc.stdout.toString().trim()) {
      return proc.stdout.toString().trim();
    }
  } catch {
    // ignore
  }
  return "demo-user";
}

async function sendDemoEvent(eventType: string, payload: Record<string, unknown>): Promise<void> {
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-GitHub-Event": eventType,
    "X-GitHub-Delivery": crypto.randomUUID(),
  };
  if (SECRET) {
    headers["X-Hub-Signature-256"] = `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;
  }

  const res = await fetch(`${HUB_URL}/webhook`, { method: "POST", headers, body });
  const text = await res.text();
  console.log(`[demo] ${eventType} -> HTTP ${res.status}: ${text}`);
}

const repo = getArg("repo") ?? detectRepo();
const actor = getArg("actor") ?? detectActor();

console.log(`[demo] Sending simulated webhooks to ${HUB_URL}/webhook for repo=${repo}, actor=${actor}`);

await sendDemoEvent("pull_request_review_comment", {
  action: "created",
  repository: { full_name: repo },
  sender: { login: "teammate-reviewer" },
  pull_request: {
    number: 101,
    user: { login: actor },
    html_url: `https://github.com/${repo}/pull/101`,
  },
  comment: {
    user: { login: "teammate-reviewer" },
    path: "src/index.ts",
    line: 42,
    body: "Consider handling the null case here before returning.",
    html_url: `https://github.com/${repo}/pull/101#discussion_r1`,
  },
});

await sendDemoEvent("workflow_run", {
  action: "completed",
  repository: { full_name: repo },
  sender: { login: "github-actions[bot]" },
  workflow_run: {
    id: 12345678,
    head_branch: "feat/demo",
    conclusion: "failure",
    actor: { login: actor },
    html_url: `https://github.com/${repo}/actions/runs/12345678`,
  },
});
