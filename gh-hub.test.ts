import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEST_PORT = 18788;
const TEST_SECRET = "test-webhook-secret";
const HUB_URL = `http://127.0.0.1:${TEST_PORT}`;

let tempDir: string;
let hubProc: ReturnType<typeof Bun.spawn>;

function signPayload(body: string): string {
  return `sha256=${createHmac("sha256", TEST_SECRET).update(body).digest("hex")}`;
}

async function postWebhook(
  eventType: string,
  payload: Record<string, unknown>,
  deliveryId = crypto.randomUUID(),
  signature?: string
): Promise<Response> {
  const body = JSON.stringify(payload);
  return fetch(`${HUB_URL}/webhook`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-GitHub-Event": eventType,
      "X-GitHub-Delivery": deliveryId,
      "X-Hub-Signature-256": signature ?? signPayload(body),
    },
    body,
  });
}

beforeAll(async () => {
  tempDir = mkdtempSync(join(tmpdir(), "gh-hub-test-"));
  const dbPath = join(tempDir, "test-queue.sqlite");

  hubProc = Bun.spawn(["bun", "run", join(import.meta.dir, "gh-hub.ts")], {
    env: {
      ...process.env,
      GH_HUB_PORT: String(TEST_PORT),
      GH_HUB_HOST: "127.0.0.1",
      GH_HUB_DB_PATH: dbPath,
      GITHUB_WEBHOOK_SECRET: TEST_SECRET,
    },
    stdout: "pipe",
    stderr: "pipe",
  });

  // Wait for /health
  for (let i = 0; i < 30; i++) {
    try {
      const res = await fetch(`${HUB_URL}/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("gh-hub failed to start for tests");
});

afterAll(async () => {
  if (hubProc) {
    hubProc.kill();
    await hubProc.exited;
  }
  if (tempDir) {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Ignore transient Windows file lock on temp dir cleanup
    }
  }
});

describe("gh-hub", () => {
  test("rejects invalid webhook signature", async () => {
    const res = await postWebhook("pull_request", {}, "deliv-bad-sig", "sha256=invalid");
    expect(res.status).toBe(401);
  });

  test("ignores self-echo issue_comment", async () => {
    const res = await postWebhook("issue_comment", {
      action: "created",
      repository: { full_name: "acme/app" },
      sender: { login: "alice" },
      issue: {
        number: 42,
        user: { login: "alice" },
        pull_request: { url: "https://api.github.com/repos/acme/app/pulls/42" },
        html_url: "https://github.com/acme/app/pull/42",
      },
      comment: {
        user: { login: "alice" },
        body: "my own comment",
        html_url: "https://github.com/acme/app/pull/42#issuecomment-1",
      },
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as { ignored?: boolean };
    expect(data.ignored).toBe(true);
  });

  test("buffers offline event and drains when matching session connects", async () => {
    const res = await postWebhook("workflow_run", {
      action: "completed",
      repository: { full_name: "acme/app" },
      sender: { login: "github-actions[bot]" },
      workflow_run: {
        id: 999,
        head_branch: "feat/test",
        conclusion: "failure",
        actor: { login: "alice" },
        html_url: "https://github.com/acme/app/actions/runs/999",
      },
    });
    expect(res.status).toBe(200);
    const postJson = (await res.json()) as { delivered?: boolean };
    expect(postJson.delivered).toBe(false);

    const controller = new AbortController();
    const streamRes = await fetch(
      `${HUB_URL}/stream?sessionId=test-sess-1&repos=acme/app&actors=alice`,
      { signal: controller.signal }
    );
    expect(streamRes.status).toBe(200);

    const reader = streamRes.body!.getReader();
    const decoder = new TextDecoder();
    let collected = "";
    while (!collected.includes("data: ")) {
      const { value, done } = await reader.read();
      if (done) break;
      collected += decoder.decode(value, { stream: true });
    }
    controller.abort();

    const dataLine = collected.split(/\r?\n/).find((l) => l.startsWith("data: "));
    expect(dataLine).toBeDefined();
    const event = JSON.parse(dataLine!.slice(6));
    expect(event.repo).toBe("acme/app");
    expect(event.target_actor).toBe("alice");
    expect(event.event_type).toBe("workflow_run");
    expect(event.toon_payload).toContain("999");
  });

  test("updates filters mid-session via POST /sessions/:id/filters", async () => {
    const controller = new AbortController();
    const streamRes = await fetch(
      `${HUB_URL}/stream?sessionId=test-sess-2&repos=acme/other&actors=alice`,
      { signal: controller.signal }
    );
    expect(streamRes.status).toBe(200);

    const filterRes = await fetch(`${HUB_URL}/sessions/test-sess-2/filters`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repos: ["acme/app", "acme/other"], actors: ["alice"] }),
    });
    expect(filterRes.status).toBe(200);
    const filterData = (await filterRes.json()) as { repos: string[] };
    expect(filterData.repos).toContain("acme/app");

    controller.abort();
  });
});
