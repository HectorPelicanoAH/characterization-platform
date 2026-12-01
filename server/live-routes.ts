import type { Express, Response } from "express";
import { z } from "zod";
import { liveCommand, liveInput, liveMap, type LiveEvent } from "../shared/live-session.ts";
import { exportSession } from "./live-scenarios.ts";
import type { LiveSessions } from "./live-sessions.ts";

const reviewSchema = z.object({
  title: z.string().trim().min(1).max(160), note: z.string().trim().max(1000),
  selected: z.boolean(), approved: z.boolean(), group: z.string().trim().max(100).optional(),
});
const videoSchema = z.object({
  gherkin: z.string().min(1).max(40000), recording: z.string().trim().min(1).max(1000),
  timestamp: z.string().trim().max(80).optional(),
});
const replaySchema = z.object({ revision: z.number().int().positive(), stockL: z.boolean().default(false) });

export function liveRoutes(app: Express, sessions: LiveSessions) {
  const streams = new Set<Response>();
  const base = "/api/sessions" as const;
  app.get(base, (_req, res) => res.json(sessions.store.list().map(({ id, input, status, createdAt }) =>
    ({ id, objective: input.objective, status, createdAt }))));
  app.post(base, (req, res) => res.status(201).json(sessions.create(liveInput.parse(req.body))));
  app.get(`${base}/:id`, (req, res) => res.json(sessions.get(req.params.id)));
  app.get(`${base}/:id/map`, (req, res) => res.json(liveMap(sessions.get(req.params.id))));
  app.post(`${base}/:id/commands`, async (req, res) => res.json(await sessions.command(req.params.id, liveCommand.parse(req.body))));
  app.get(`${base}/:id/events`, (req, res) => {
    const id = req.params.id;
    sessions.get(id);
    const cursor = z.coerce.number().int().min(0).safeParse(req.get("Last-Event-ID") ?? req.query.after ?? 0);
    if (!cursor.success) return res.status(400).json({ error: "Secuencia de eventos inválida." });
    res.set({ "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store, no-transform",
      "X-Accel-Buffering": "no" });
    res.flushHeaders();
    streams.add(res);
    const send = (event: LiveEvent) => {
      if (!res.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`)) res.end();
    };
    const stop = sessions.store.subscribe(id, send);
    const heart = setInterval(() => { if (!res.write(": heartbeat\n\n")) res.end(); }, 15000);
    res.on("close", () => { stop(); clearInterval(heart); streams.delete(res); });
    for (const event of sessions.store.events(id, cursor.data)) {
      if (res.writableEnded) break;
      send(event);
    }
  });
  app.post(`${base}/:id/video`, async (req, res) => res.json(await sessions.import(req.params.id, videoSchema.parse(req.body))));
  app.get(`${base}/:id/export`, (req, res) => {
    const session = sessions.get(req.params.id);
    const archive = exportSession(session);
    res.set({ "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="characterize-${session.id}.zip"` });
    res.send(archive);
  });
  app.patch("/api/flows/:id", async (req, res) => res.json(await sessions.review(req.params.id, reviewSchema.parse(req.body))));
  app.post("/api/flows/:id/contrast", async (req, res) => res.json(await sessions.contrast(req.params.id,
    z.object({ flowId: z.uuid() }).parse(req.body).flowId)));
  app.post("/api/flows/:id/replays", async (req, res) => {
    const input = replaySchema.parse(req.body);
    res.status(202).json(await sessions.replay(req.params.id, input.revision, input.stockL));
  });
  return () => { for (const res of streams) res.end(); };
}
