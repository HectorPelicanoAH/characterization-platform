import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { LiveEvent, LiveEventDraft, LiveSession } from "../shared/live-session.ts";

export class LiveStore {
  private readonly db: DatabaseSync;
  private readonly listeners = new Map<string, Set<(event: LiveEvent) => void>>();

  constructor(root: string) {
    const dir = join(root, "live");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dir, "sessions.sqlite"));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, projection TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (
        session_id TEXT NOT NULL, seq INTEGER NOT NULL, event TEXT NOT NULL,
        PRIMARY KEY (session_id, seq)
      );
      CREATE TABLE IF NOT EXISTS commands (
        session_id TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (session_id, id)
      );
    `);
  }

  list(): LiveSession[] {
    return this.db.prepare("SELECT projection FROM sessions ORDER BY rowid DESC").all()
      .map(row => JSON.parse(String(row.projection)));
  }

  get(id: string): LiveSession | undefined {
    const row = this.db.prepare("SELECT projection FROM sessions WHERE id = ?").get(id);
    return row && JSON.parse(String(row.projection));
  }

  hasCommand(session: string, command: string) {
    return !!this.db.prepare("SELECT 1 FROM commands WHERE session_id = ? AND id = ?").get(session, command);
  }

  events(id: string, after: number): LiveEvent[] {
    return this.db.prepare("SELECT event FROM events WHERE session_id = ? AND seq > ? ORDER BY seq")
      .all(id, after).map(row => JSON.parse(String(row.event)));
  }

  save(session: LiveSession, drafts: LiveEventDraft[], command?: string) {
    const events = drafts.map((draft, index) => ({
      ...draft, sessionId: session.id, seq: session.seq + index + 1, timestamp: new Date().toISOString(),
    }));
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (command) this.db.prepare("INSERT INTO commands VALUES (?, ?)").run(session.id, command);
      const insert = this.db.prepare("INSERT INTO events VALUES (?, ?, ?)");
      for (const event of events) insert.run(session.id, event.seq, JSON.stringify(event));
      this.db.prepare(`INSERT INTO sessions VALUES (?, ?)
        ON CONFLICT(id) DO UPDATE SET projection = excluded.projection`)
        .run(session.id, JSON.stringify({ ...session, seq: session.seq + events.length }));
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    session.seq += events.length;
    for (const event of events) for (const send of this.listeners.get(session.id) ?? []) send(event);
    return session;
  }

  subscribe(id: string, send: (event: LiveEvent) => void) {
    const listeners = this.listeners.get(id) ?? new Set();
    listeners.add(send);
    this.listeners.set(id, listeners);
    return () => {
      listeners.delete(send);
      if (!listeners.size) this.listeners.delete(id);
    };
  }

  close() {
    this.db.close();
  }
}
