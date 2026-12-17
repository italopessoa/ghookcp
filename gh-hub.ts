import { Database } from "bun:sqlite";
import { createHmac, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { encode } from "@toon-format/toon";

const PORT = Number(process.env.GH_HUB_PORT ?? 8788);
const HOST = process.env.GH_HUB_HOST ?? "127.0.0.1";
const TTL_MS = Number(process.env.GH_HUB_TTL_MS ?? 2 * 60 * 60 * 1000);
const WEBHOOK_SECRET = process.env.GITHUB_WEBHOOK_SECRET ?? "";
const DB_PATH = process.env.GH_HUB_DB_PATH ?? join(import.meta.dir, "queue.sqlite");
const ALLOW_SELF =
  process.argv.includes("--allow-self") ||
  process.env.GH_HUB_ALLOW_SELF?.toLowerCase() === "true";

interface EventRow {
  id: number;
  delivery_id: string | null;
  repo: string;
  target_actor: string;
  event_type: string;
  action: string;
  toon_payload: string;
  status: string;
  created_at: number;
}

interface Session {
  id: string;
  repos: Set<string>;
  actors: Set<string>;
  events: Set<string>;
  controller: ReadableStreamDefaultController<Uint8Array>;
  keepaliveTimer: ReturnType<typeof setInterval>;
}

const db = new Database(DB_PATH, { create: true });
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    delivery_id TEXT UNIQUE,
    repo TEXT NOT NULL,
    target_actor TEXT NOT NULL,
    event_type TEXT NOT NULL,
    action TEXT NOT NULL,
    toon_payload TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_pending ON events (status, repo, target_actor);
`);

const insertEventStmt = db.prepare(`
  INSERT OR IGNORE INTO events (delivery_id, repo, target_actor, event_type, action, toon_payload, status, created_at)
  VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
`);
const markDeliveredStmt = db.prepare(`UPDATE events SET status = 'delivered' WHERE id = ?`);
const sweepExpiredStmt = db.prepare(`DELETE FROM events WHERE created_at < ?`);
const selectPendingStmt = db.prepare(`
  SELECT * FROM events WHERE status = 'pending' ORDER BY id ASC
`);
const selectRecentStmt = db.prepare(`
  SELECT * FROM events ORDER BY id DESC LIMIT ?
`);

const sessions = new Map<string, Session>();
const encoder = new TextEncoder();

function parseCsvSet(value: string | null | undefined): Set<string> {
  if (!value) return new Set();
  return new Set(
    value
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

function verifySignature(rawBody: string, signatureHeader: string | null): boolean {
  if (!WEBHOOK_SECRET) return true;
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) return false;
  const expected = `sha256=${createHmac("sha256", WEBHOOK_SECRET).update(rawBody).digest("hex")}`;
  const a = Buffer.from(signatureHeader);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

interface ExtractedEvent {
  repo: string;
  targetActor: string;
  action: string;
  compact: Record<string, unknown>;
}

const PR_ACTIONS = new Set(["opened", "synchronize", "closed", "reopened", "review_requested"]);

function extractAndFilter(eventType: string, payload: Record<string, any>): ExtractedEvent | null {
  const repo: string | undefined = payload.repository?.full_name;
  const action: string = payload.action ?? "";
  const sender: string | undefined = payload.sender?.login;

  if (!repo) return null;

  switch (eventType) {
    case "pull_request": {
      if (!PR_ACTIONS.has(action)) return null;
      const pr = payload.pull_request;
      const targetActor: string | undefined = pr?.user?.login;
      if (!targetActor) return null;
      return {
        repo,
        targetActor,
        action,
        compact: {
          event: eventType,
          action,
          repo,
          pr_number: pr.number,
          branch: pr.head?.ref,
          author: sender ?? targetActor,
          url: pr.html_url,
        },
      };
    }

    case "pull_request_review": {
      if (action !== "submitted") return null;
      const pr = payload.pull_request;
      const review = payload.review;
      const targetActor: string | undefined = pr?.user?.login;
      if (!targetActor) return null;
      return {
        repo,
        targetActor,
        action,
        compact: {
          event: eventType,
          action,
          repo,
          pr_number: pr.number,
          author: review?.user?.login ?? sender,
          state: review?.state,
          comment: review?.body ? { body: review.body } : undefined,
          url: review?.html_url ?? pr.html_url,
        },
      };
    }

    case "pull_request_review_comment": {
      if (action !== "created") return null;
      const pr = payload.pull_request;
      const comment = payload.comment;
      const targetActor: string | undefined = pr?.user?.login;
      if (!targetActor) return null;
      if (!ALLOW_SELF && sender && sender.toLowerCase() === targetActor.toLowerCase()) return null;
      return {
        repo,
        targetActor,
        action,
        compact: {
          event: eventType,
          action,
          repo,
          pr_number: pr.number,
          author: comment?.user?.login ?? sender,
          comment: {
            path: comment?.path,
            line: comment?.line ?? comment?.original_line,
            body: comment?.body,
          },
          url: comment?.html_url ?? pr.html_url,
        },
      };
    }

    case "issue_comment": {
      if (action !== "created") return null;
      const issue = payload.issue;
      const comment = payload.comment;
      if (!ALLOW_SELF && !issue?.pull_request) return null;
      const targetActor: string | undefined = issue.user?.login;
      if (!targetActor) return null;
      if (!ALLOW_SELF && sender && sender.toLowerCase() === targetActor.toLowerCase()) return null;
      return {
        repo,
        targetActor,
        action,
        compact: {
          event: eventType,
          action,
          repo,
          pr_number: issue.number,
          author: comment?.user?.login ?? sender,
          comment: {
            body: comment?.body,
          },
          url: comment?.html_url ?? issue.html_url,
        },
      };
    }

    case "workflow_run": {
      const run = payload.workflow_run;
      if (action !== "completed" || run?.conclusion !== "failure") return null;
      const targetActor: string | undefined =
        run.actor?.login ?? run.triggering_actor?.login;
      if (!targetActor) return null;
      return {
        repo,
        targetActor,
        action,
        compact: {
          event: eventType,
          action,
          repo,
          run_id: run.id,
          branch: run.head_branch,
          conclusion: run.conclusion,
          author: targetActor,
          url: run.html_url,
        },
      };
    }

    default:
      return null;
  }
}

function matchesFilters(
  filters: { repos: Set<string>; actors: Set<string>; events: Set<string> },
  row: EventRow
): boolean {
  const repoMatch = filters.repos.size === 0 || filters.repos.has(row.repo.toLowerCase());
  const actorMatch =
    filters.actors.size === 0 || filters.actors.has(row.target_actor.toLowerCase());
  const eventMatch =
    filters.events.size === 0 || filters.events.has(row.event_type.toLowerCase());
  return repoMatch && actorMatch && eventMatch;
}

function sessionMatches(session: Session, row: EventRow): boolean {
  return matchesFilters(session, row);
}

function sendSseEvent(session: Session, row: EventRow): boolean {
  try {
    const payload = JSON.stringify({
      id: row.id,
      repo: row.repo,
      target_actor: row.target_actor,
      event_type: row.event_type,
      action: row.action,
      toon_payload: row.toon_payload,
      created_at: row.created_at,
    });
    session.controller.enqueue(encoder.encode(`data: ${payload}\n\n`));
    return true;
  } catch {
    return false;
  }
}

function drainPendingForSession(session: Session): void {
  const pendingRows = selectPendingStmt.all() as EventRow[];
  for (const row of pendingRows) {
    if (sessionMatches(session, row)) {
      if (sendSseEvent(session, row)) {
        markDeliveredStmt.run(row.id);
      }
    }
  }
}

function sweepExpired(): void {
  sweepExpiredStmt.run(Date.now() - TTL_MS);
}

const server = Bun.serve({
  hostname: HOST,
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url);

    if (req.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true, sessions: sessions.size });
    }

    if (req.method === "POST" && url.pathname === "/webhook") {
      const rawBody = await req.text();
      const sig = req.headers.get("x-hub-signature-256");
      if (!verifySignature(rawBody, sig)) {
        return new Response("Invalid signature", { status: 401 });
      }

      const eventType = req.headers.get("x-github-event") ?? "";
      const deliveryId = req.headers.get("x-github-delivery");

      let payload: Record<string, any>;
      try {
        payload = JSON.parse(rawBody);
      } catch {
        return new Response("Invalid JSON", { status: 400 });
      }

      const extracted = extractAndFilter(eventType, payload);
      if (!extracted) {
        console.log(`[gh-hub] ignored ${eventType} (${payload.action ?? "-"})`);
        return Response.json({ ok: true, ignored: true });
      }

      const toonPayload = encode(extracted.compact);
      const now = Date.now();
      const result = insertEventStmt.run(
        deliveryId,
        extracted.repo,
        extracted.targetActor,
        eventType,
        extracted.action,
        toonPayload,
        now
      );

      if (result.changes === 0) {
        return Response.json({ ok: true, duplicate: true });
      }

      const row: EventRow = {
        id: Number(result.lastInsertRowid),
        delivery_id: deliveryId,
        repo: extracted.repo,
        target_actor: extracted.targetActor,
        event_type: eventType,
        action: extracted.action,
        toon_payload: toonPayload,
        status: "pending",
        created_at: now,
      };

      let delivered = false;
      for (const session of sessions.values()) {
        if (sessionMatches(session, row)) {
          if (sendSseEvent(session, row)) {
            delivered = true;
          }
        }
      }

      if (delivered) {
        markDeliveredStmt.run(row.id);
      }

      console.log(
        `[gh-hub] ${eventType}/${extracted.action} repo=${extracted.repo} actor=${extracted.targetActor} id=${row.id} (${delivered ? "delivered" : "buffered"})`
      );

      return Response.json({ ok: true, id: row.id, delivered });
    }

    if (req.method === "GET" && url.pathname === "/stream") {
      const sessionId = url.searchParams.get("sessionId") ?? crypto.randomUUID();
      const repos = parseCsvSet(url.searchParams.get("repos"));
      const actors = parseCsvSet(url.searchParams.get("actors"));
      const events = parseCsvSet(url.searchParams.get("events"));

      sweepExpired();

      const existing = sessions.get(sessionId);
      if (existing) {
        clearInterval(existing.keepaliveTimer);
        try {
          existing.controller.close();
        } catch {
          // ignore
        }
        sessions.delete(sessionId);
      }

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const keepaliveTimer = setInterval(() => {
            try {
              controller.enqueue(encoder.encode(": keepalive\n\n"));
            } catch {
              clearInterval(keepaliveTimer);
              sessions.delete(sessionId);
            }
          }, 30_000);

          const session: Session = {
            id: sessionId,
            repos,
            actors,
            events,
            controller,
            keepaliveTimer,
          };

          sessions.set(sessionId, session);
          controller.enqueue(encoder.encode(`: connected ${sessionId}\n\n`));
          drainPendingForSession(session);
        },
        cancel() {
          const session = sessions.get(sessionId);
          if (session) {
            clearInterval(session.keepaliveTimer);
            sessions.delete(sessionId);
          }
        },
      });

      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      });
    }

    const filterMatch = url.pathname.match(/^\/sessions\/([^/]+)\/filters$/);
    if (req.method === "POST" && filterMatch) {
      const sessionId = decodeURIComponent(filterMatch[1]);
      const session = sessions.get(sessionId);
      if (!session) {
        return new Response("Session not found", { status: 404 });
      }

      let body: { repos?: string[]; actors?: string[]; events?: string[] };
      try {
        body = await req.json();
      } catch {
        return new Response("Invalid JSON", { status: 400 });
      }

      if (Array.isArray(body.repos)) {
        session.repos = new Set(body.repos.map((s) => s.trim().toLowerCase()).filter(Boolean));
      }
      if (Array.isArray(body.actors)) {
        session.actors = new Set(body.actors.map((s) => s.trim().toLowerCase()).filter(Boolean));
      }
      if (Array.isArray(body.events)) {
        session.events = new Set(body.events.map((s) => s.trim().toLowerCase()).filter(Boolean));
      }

      drainPendingForSession(session);
      return Response.json({
        ok: true,
        repos: [...session.repos],
        actors: [...session.actors],
        events: [...session.events],
      });
    }

    if (req.method === "POST" && url.pathname === "/events/drain") {
      let body: { repos?: string[]; actors?: string[]; events?: string[]; limit?: number } = {};
      try {
        const text = await req.text();
        if (text.trim()) body = JSON.parse(text);
      } catch {
        return new Response("Invalid JSON", { status: 400 });
      }

      sweepExpired();

      const filters = {
        repos: new Set((body.repos ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean)),
        actors: new Set((body.actors ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean)),
        events: new Set((body.events ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean)),
      };
      const limit = Math.max(1, Math.min(Number(body.limit ?? 50), 200));

      const pendingRows = selectPendingStmt.all() as EventRow[];
      const drained: EventRow[] = [];
      for (const row of pendingRows) {
        if (drained.length >= limit) break;
        if (matchesFilters(filters, row)) {
          markDeliveredStmt.run(row.id);
          drained.push({ ...row, status: "delivered" });
        }
      }

      console.log(`[gh-hub] drain -> ${drained.length} event(s)`);
      return Response.json({ ok: true, events: drained });
    }

    if (req.method === "GET" && url.pathname === "/events/recent") {
      sweepExpired();

      const filters = {
        repos: parseCsvSet(url.searchParams.get("repos")),
        actors: parseCsvSet(url.searchParams.get("actors")),
        events: parseCsvSet(url.searchParams.get("events")),
      };
      const limit = Math.max(1, Math.min(Number(url.searchParams.get("limit") ?? 20), 200));

      const rows = (selectRecentStmt.all(limit * 3) as EventRow[])
        .filter((row) => matchesFilters(filters, row))
        .slice(0, limit);

      return Response.json({ ok: true, events: rows });
    }

    return new Response("Not found", { status: 404 });
  },
});

console.log(`gh-hub listening on http://${server.hostname}:${server.port} (db: ${DB_PATH})`);
