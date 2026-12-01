import { libraryEntry, consolidatedLibrary, namedReport } from "./library.ts";
import {diagnostics} from "./diagnostics.ts";
import express from "express";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { zipSync, strToU8 } from "fflate";
import { z } from "zod";
import { providers, settingsSchema, runInputSchema } from "../shared/model.ts";
import { Store } from "./store.ts";
import { Accounts } from "./providers.ts";
import { collectContext } from "./context.ts";
import { Runs } from "./runs.ts";
import { codexModels } from "./catalog.ts";
import { Refinements, refinementAI } from "./refinements.ts";
import { LiveSessions } from "./live-sessions.ts";
import { LiveStore } from "./live-store.ts";
import { livePlanner } from "./live-planner.ts";
import { liveRoutes } from "./live-routes.ts";

export async function startServer(port = Number(process.env.PORT ?? 4320)) {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const store = new Store(
    process.env.CHARACTERIZE_DATA_DIR ?? join(root, ".data"),
  );
  const accounts = new Accounts(store.root);
  const runs = new Runs(store, accounts);
  const refinements = new Refinements(store, id => runs.get(id), refinementAI(store, accounts));
  let catalogCache:
    { at: number; models: Awaited<ReturnType<typeof codexModels>> } | undefined;
  const app = express();
  const live = new LiveSessions(new LiveStore(store.root), livePlanner(store, accounts));
  app.disable("x-powered-by");
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const origins = new Set([...hosts].map(host => `http://${host}`));
  const preview = process.env.CHARACTERIZE_PREVIEW_ORIGIN;
  if (preview) {
    const url = new URL(preview);
    if (url.protocol !== "https:" || !url.hostname.endsWith("--preview.chatgpt.site"))
      throw new Error("Expected an authenticated Cloud preview origin.");
    hosts.add(url.host);
    origins.add(url.origin);
  }
  app.use((req, res, next) => {
    if (!hosts.has(req.headers.host ?? ""))
      return res.status(403).json({ error: "Host not allowed." });
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    next();
  });
  app.use("/api", (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    if (
      req.headers.origin &&
      !origins.has(req.headers.origin)
    )
      return res.status(403).json({ error: "Origin not allowed." });
    if (req.headers["x-characterize"] !== "1")
      return res
        .status(403)
        .json({ error: "Open the local application to access this endpoint." });
    next();
  });
  app.use(express.json({ limit: "256kb" }));
  const closeLiveStreams = liveRoutes(app, live);
  app.get("/api/settings", (_req, res) => res.json(store.settings()));
  app.get("/api/characterization", (_req, res) => res.json(store.characterization()));
  app.put("/api/characterization", (req, res) => res.json(store.saveCharacterization(req.body)));
  app.put("/api/settings", async (req, res) => {
    const settings = settingsSchema.parse(req.body);
    await collectContext(settings.directories);
    store.saveSettings(settings);
    res.json(settings);
  });
  app.post("/api/context/preview", async (req, res) => {
    const settings = settingsSchema.parse(req.body);
    const context = await collectContext(settings.directories);
    res.json({
      ...context,
      files: context.files.map(({ path, hash, content }) => ({
        path,
        hash,
        characters: content.length,
      })),
    });
  });
  app.get("/api/accounts", async (_req, res) => res.json(await accounts.all()));
  app.get("/api/models/:provider", async (req, res) => {
    const provider = z.enum(providers).parse(req.params.provider);
    if (provider === "copilot") return res.json(await accounts.models());
    if (provider === "codex") {
      if (!catalogCache || Date.now() - catalogCache.at > 300000)
        catalogCache = {
          at: Date.now(),
          models: await codexModels(store.root).catch(() => []),
        };
      return res.json(catalogCache.models);
    }
    res.json(
      provider === "claude"
        ? ["sonnet", "opus", "haiku"].map((id) => ({
            id,
            name: id,
            efforts: [],
          }))
        : [],
    );
  });
  app.post("/api/accounts/:id/login", (req, res) => {
    accounts.startLogin(z.enum(providers).parse(req.params.id));
    res.json({ started: true });
  });
  app.post("/api/accounts/:id/cancel", (req, res) => {
    accounts.cancelLogin(z.enum(providers).parse(req.params.id));
    res.json({ cancelled: true });
  });
  app.post("/api/accounts/:id/answer", (req, res) => {
    accounts.answerLogin(z.enum(providers).parse(req.params.id), z.string().max(1000).parse(req.body.value));
    res.json({ accepted: true });
  });
  app.post("/api/accounts/:id/disconnect", async (req, res) => {
    await accounts.disconnect(z.enum(providers).parse(req.params.id));
    res.json({ disconnected: true });
  });
  diagnostics(app,store,runs);
  function library() {
    return consolidatedLibrary(store.runs().map(run => libraryEntry(store, runs.get(run.id) ?? run)).filter(entry => entry.scenarios.length));
  }
  library(); // Recover earlier runs on startup without inference.
  app.post("/api/library/:id/:scenario/refine", (req, res) => {
    const input = z.object({ comment: z.string().trim().min(1).max(12000), parentId: z.string().uuid().optional() }).parse(req.body);
    res.status(202).json(refinements.start(req.params.id, req.params.scenario, input.comment, input.parentId));
  });
  app.get("/api/refinements/:id", (req, res) => {
    const job = refinements.get(req.params.id);
    if (!job) return res.status(404).json({ error: "Refinement preview expired. Start a new request." });
    res.json(job);
  });
  app.post("/api/refinements/:id/apply", (req, res) => {
    const { targets } = z.object({ targets: z.array(z.string().max(110)).min(1).max(30) }).parse(req.body);
    res.json(refinements.apply(req.params.id, targets));
  });
  app.delete("/api/refinements/:id", (req, res) => {
    refinements.cancel(req.params.id);
    res.json({ cancelled: true });
  });
  app.delete("/api/recent/:id",(req,res)=>{
    const run=store.run(req.params.id);
    if(!run)return res.status(404).json({error:"Exploration not found"});
    if(run.status==="running")return res.status(409).json({error:"Wait for the exploration to finish."});
    store.exclude(run.id);
    res.json({removed:true});
  });
  app.delete("/api/library/:id/:scenario",(req,res)=>{
    const run=runs.get(req.params.id);
    if(!run)return res.status(404).json({error:"Exploration not found"});
    if(run.status==="running")return res.status(409).json({error:"Wait for the exploration to finish."});
    const scenario = libraryEntry(store,run).scenarios.find(s=>s.id===req.params.scenario);
    if(!scenario)return res.status(404).json({error:"Scenario not found"});
    const entries = req.query.allObservations === "1" ? store.runs().filter(item=>item.status!=="running") : [run];
    for (const item of entries) {
      for (const candidate of libraryEntry(store,runs.get(item.id) ?? item).scenarios.filter(s=>s.fingerprint===scenario.fingerprint)) {
        for (const occurrence of candidate.occurrences) store.exclude(occurrence.runId,occurrence.scenarioId);
      }
      libraryEntry(store,runs.get(item.id) ?? item);
    }
    res.json(req.query.allObservations === "1" ? library() : libraryEntry(store,run));
  });
  app.get("/api/decision-maps", (_req,res)=>res.json(runs.maps()));
  app.get("/api/application-map/sites", (_req,res)=>res.json(runs.applicationSites()));
  app.get("/api/application-map", (req,res)=>{
    const site = z.string().url().max(2048).parse(req.query.site);
    if (!runs.applicationSites().includes(site)) return res.status(404).json({error:"Site not found."});
    res.json(runs.applicationMap(site));
  });
  app.get("/api/library", (_req,res)=>res.json(library()));
  app.get("/api/runs/:id/scenarios", (req,res)=>{
    const run=runs.get(req.params.id);
    if(!run) return res.status(404).json({error:"Exploration not found"});
    res.json(libraryEntry(store,run));
  });
  app.get("/api/runs", (_req, res) =>
    res.json(
      store
        .runs()
        .map(({ logs, evidence, report, discoveries, ...run }) => ({
          ...run,
          flowCount: report?.flows.length ?? 0,
          removedFromRecent:store.exclusions(run.id).recent,
        })),
    ),
  );
  app.post("/api/runs", async (req, res) => {
    const input = runInputSchema.parse(req.body);
    if (hosts.has(new URL(input.url).host))
      throw new Error(
        "Enter the URL of the site you want to characterize.",
      );
    res.status(201).json(await runs.start(input));
  });
  app.get("/api/runs/:id", (req, res) => {
    const run = runs.get(req.params.id);
    if (!run)
      return res.status(404).json({ error: "Exploration not found." });
    res.json(run);
  });
  app.get("/api/runs/:id/service-map", (req, res) => {
    const map = runs.serviceMap(req.params.id);
    if (!map) return res.status(404).json({ error: "Exploration not found." });
    res.json(map);
  });
  app.post("/api/runs/:id/cancel", (req, res) => {
    runs.cancel(req.params.id);
    res.json({ cancelled: true });
  });
  app.post("/api/runs/:id/resume", async (req, res) => {
    res.status(202).json(await runs.resumeReport(req.params.id));
  });
  app.get("/api/runs/:id/export", (req, res) => {
    const run = runs.get(req.params.id);
    if (!run?.report)
      return res
        .status(404)
        .json({ error: "No results available to export yet." });
    const files: Record<string, Uint8Array> = {
      "report.json": strToU8(JSON.stringify(namedReport(store,run), null, 2)),
      "scenarios.feature": strToU8(libraryEntry(store,run).feature),
      "evidence.json": strToU8(JSON.stringify(run.evidence, null, 2)),
      "package.json": strToU8(
        JSON.stringify(
          {
            name: "characterization-suite",
            private: true,
            type: "module",
            scripts: { test: "playwright test" },
            devDependencies: { "@playwright/test": "1.65.1" },
          },
          null,
          2,
        ),
      ),
      "playwright.config.ts": strToU8(
        "import { defineConfig } from '@playwright/test';\nexport default defineConfig({ testDir: './tests', use: { trace: 'retain-on-failure' }, reporter: [['list'], ['html', { open: 'never' }]] });\n",
      ),
      "README.md": strToU8(
        `# Characterization of ${run.url}\n\n${run.report.summary}\n\nReview the generated tests against the recorded evidence before running the suite.\n\nInstall: npm install\nBrowser: npx playwright install chromium\nRun: npm test\n\nCoverage gaps:\n${run.report.gaps.map((g) => "- " + g).join("\n")}\n`,
      ),
    };
    run.report.flows.forEach((flow, i) => {
      files[`tests/flow-${i + 1}.spec.ts`] = strToU8(flow.testCode);
    });
    res.setHeader("Content-Type", "application/zip");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="characterization-${run.id.slice(0, 8)}.zip"`,
    );
    res.send(Buffer.from(zipSync(files)));
  });
  app.use("/api", (_req, res) =>
    res.status(404).json({ error: "Route not found." }),
  );
  app.use(
    (
      error: Error,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      res
        .status(400)
        .json({
          error:
            error instanceof z.ZodError
              ? error.issues.map((i) => i.message).join("\n")
              : error.message,
        });
    },
  );
  let vite: Awaited<ReturnType<typeof createServer>> | undefined;
  if (process.argv.includes("--production")) {
    app.use(express.static(join(root, "dist")));
    app.get("/{*path}", (_req, res) =>
      res.sendFile(join(root, "dist", "index.html")),
    );
  } else {
    vite = await createServer({
      root,
      server: { middlewareMode: true, hmr: false, fs:{deny:["**/.data/**","**/.env*","**/.git/**","**/*.{pem,crt}"]} },
      appType: "spa",
    });
    app.use(vite.middlewares);
  }
  const server = app.listen(port, preview ? "0.0.0.0" : "127.0.0.1", () =>
    console.log(`Characterize · http://127.0.0.1:${port}`),
  );
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    process.off("SIGINT", close);
    process.off("SIGTERM", close);
    closeLiveStreams();
    const stopped = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await live.close();
    runs.shutdown();
    refinements.shutdown();
    accounts.shutdown();
    await vite?.close();
    await stopped;
  })();
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  return { server, close };
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await startServer();
