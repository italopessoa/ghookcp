import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const HUB_URL = (process.env.GH_HUB_URL ?? "http://127.0.0.1:8788").replace(/\/+$/, "");
const SESSION_ID = crypto.randomUUID();

function normalizeGitRemote(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim().replace(/\.git$/, "");
  // SSH: git@github.com:owner/repo or ssh://git@github.com/owner/repo
  const sshMatch = trimmed.match(/github\.com[:/]([^/]+\/[^/]+)$/);
  if (sshMatch) return sshMatch[1];
  return null;
}

function detectRepo(): string | null {
  try {
    const proc = Bun.spawnSync(["git", "remote", "get-url", "origin"], {
      cwd: process.cwd(),
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) return null;
    return normalizeGitRemote(proc.stdout.toString());
  } catch {
    return null;
  }
}

function detectActor(): string | null {
  if (process.env.GH_ACTOR?.trim()) {
    return process.env.GH_ACTOR.trim();
  }
  try {
    const proc = Bun.spawnSync(["gh", "api", "user", "--jq", ".login"], {
      cwd: process.cwd(),
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) return null;
    const login = proc.stdout.toString().trim();
    return login || null;
  } catch {
    return null;
  }
}

let activeRepos: string[] = [];
let activeActors: string[] = [];
let activeEvents: string[] = [];

const detectedRepo = detectRepo();
const detectedActor = detectActor();
if (detectedRepo) activeRepos = [detectedRepo];
if (detectedActor) activeActors = [detectedActor];

const server = new Server(
  {
    name: "gh-webhooks",
    version: "0.1.0",
  },
  {
    capabilities: {
      experimental: {
        "claude/channel": {},
      },
      tools: {},
    },
  }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "set_webhook_filters",
      description:
        "Update the active GitHub webhook subscription filters (repos, actors, events) for this session.",
      inputSchema: {
        type: "object",
        properties: {
          repos: {
            type: "array",
            items: { type: "string" },
            description: "List of owner/repo slugs to subscribe to (empty = all).",
          },
          actors: {
            type: "array",
            items: { type: "string" },
            description: "List of GitHub usernames (PR/run authors) to match (empty = all).",
          },
          events: {
            type: "array",
            items: { type: "string" },
            description: "Optional list of GitHub event types to match (empty = all).",
          },
        },
      },
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name !== "set_webhook_filters") {
    throw new Error(`Unknown tool: ${request.params.name}`);
  }

  const args = (request.params.arguments ?? {}) as {
    repos?: string[];
    actors?: string[];
    events?: string[];
  };

  if (Array.isArray(args.repos)) activeRepos = args.repos;
  if (Array.isArray(args.actors)) activeActors = args.actors;
  if (Array.isArray(args.events)) activeEvents = args.events;

  const res = await fetch(`${HUB_URL}/sessions/${encodeURIComponent(SESSION_ID)}/filters`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      repos: activeRepos,
      actors: activeActors,
      events: activeEvents,
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    return {
      isError: true,
      content: [{ type: "text", text: `Failed to update filters: ${res.status} ${text}` }],
    };
  }

  const data = await res.json();
  return {
    content: [{ type: "text", text: `Updated webhook filters: ${JSON.stringify(data)}` }],
  };
});

async function connectSseLoop(): Promise<void> {
  let backoffMs = 1000;

  while (true) {
    const params = new URLSearchParams({
      sessionId: SESSION_ID,
      repos: activeRepos.join(","),
      actors: activeActors.join(","),
      events: activeEvents.join(","),
    });

    try {
      const res = await fetch(`${HUB_URL}/stream?${params.toString()}`, {
        headers: { Accept: "text/event-stream" },
      });

      if (!res.ok || !res.body) {
        throw new Error(`HTTP ${res.status}`);
      }

      console.error(
        `[gh-mcp] Connected to ${HUB_URL} (session=${SESSION_ID}, repos=${activeRepos.join(",") || "*"}, actors=${activeActors.join(",") || "*"})`
      );
      backoffMs = 1000;

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const jsonStr = line.slice(6).trim();
          if (!jsonStr) continue;

          try {
            const event = JSON.parse(jsonStr) as {
              repo: string;
              event_type: string;
              action: string;
              toon_payload: string;
            };

            await server.notification({
              method: "notifications/claude/channel",
              params: {
                content: event.toon_payload,
                meta: {
                  repo: event.repo,
                  event: event.event_type,
                  action: event.action,
                },
              },
            });
          } catch (err) {
            console.error("[gh-mcp] Failed to forward SSE event:", err);
          }
        }
      }
    } catch (err) {
      console.error(`[gh-mcp] SSE disconnected (${String(err)}), retrying in ${backoffMs}ms...`);
    }

    await new Promise((resolve) => setTimeout(resolve, backoffMs));
    backoffMs = Math.min(backoffMs * 2, 30_000);
  }
}

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[gh-mcp] MCP stdio server started");
  void connectSseLoop();
}

main().catch((err) => {
  console.error("[gh-mcp] Fatal error:", err);
  process.exit(1);
});
