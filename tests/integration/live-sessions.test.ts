import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import express from "express";
import { chromium } from "playwright";
import { expect } from "@playwright/test";
import { unzipSync, strFromU8 } from "fflate";
import { Parser, AstBuilder, GherkinClassicTokenMatcher } from "@cucumber/gherkin";
import { demoUrl, liveInput, type LiveCommand, type LiveEvent, type LiveSession } from "../../shared/live-session.ts";
import { LiveBrowser } from "../../server/live-browser.ts";
import { LiveStore } from "../../server/live-store.ts";
import { LiveSessions } from "../../server/live-sessions.ts";
import { liveRoutes } from "../../server/live-routes.ts";
import { startServer } from "../../server/index.ts";

process.env.CHARACTERIZE_LIVE_HEADLESS ??= "1";
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until<T>(read: () => T, predicate: (value: T) => boolean, message: string) {
  for (let attempt = 0; attempt < 160; attempt++) {
    const value = read();
    if (predicate(value)) return value;
    await delay(50);
  }
  assert.fail(message + ": " + JSON.stringify(read()));
}

test("manual capture, agent hand-off, SSE catch-up, replay regression and export", { timeout: 50000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "characterize-live-test-"));
  const store = new LiveStore(dir);
  let browser: LiveBrowser;
  const sessions = new LiveSessions(store, undefined, async (input, options) => {
    browser = await LiveBrowser.open(input, options);
    return browser;
  });
  const app = express();
  app.use(express.json());
  const closeStreams = liveRoutes(app, sessions);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}/api`;
  const input = liveInput.parse({ url: demoUrl, role: "Invitado", limits: "Terminar antes de comprar",
    objective: "Caracterizar las tallas del catálogo", mode: "manual" });
  const send = async (path: string, value: unknown, method = "POST") => {
    const response = await fetch(base + path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
    const body = await response.text();
    assert(response.ok, body);
    return JSON.parse(body);
  };
  try {
    const created: LiveSession = await send("/sessions", input);
    const read = () => sessions.get(created.id);
    const path = "/sessions/" + created.id;
    const command = (command: LiveCommand) => send(path + "/commands", command);
    const start = { type: "start" as const, id: randomUUID() };
    const started: LiveSession = await command(start);
    assert.equal(started.owner, "human");
    assert.equal((await command(start)).seq, started.seq);
    await browser!.page.getByRole("link", { name: "Ver CAM-01" }).click();
    await until(read, session => session.actions.length === 1, "human navigation was not captured");
    await browser!.page.getByRole("button", { name: "Talla L" }).click();
    const observed = await until(read, session => session.flows.length === 1, "manual flow was not discovered");
    const flowL = observed.flows[0];
    assert.equal(flowL.variant, "L");
    assert.deepEqual(observed.actions.map(action => action.actor), ["human", "human"]);
    assert(observed.observations.at(-1)?.controls.some(item => item.name === "Avísame"));
    assert.deepEqual(observed.network.map(item => [item.method, item.route, item.status, item.correlation]),
      [["GET", "/api/products/{sku}/stock", 200, "candidate"]]);
    assert.equal(observed.network[0].actionId, observed.actions[1].id);

    const handoff = await command({ type: "take-control", private: true, id: randomUUID() });
    await browser!.page.getByRole("button", { name: "Talla M" }).click();
    await browser!.page.getByText("En stock", { exact: true }).waitFor();
    assert.equal(read().seq, handoff.seq);
    await command({ type: "resume", id: randomUUID() });
    assert.deepEqual(read().network, observed.network);
    await command({ type: "guide", id: randomUUID(), text: "¿Y la otra?" });
    const question = read().question;
    assert(question);
    const snapshot = await (await fetch(base + path)).json() as LiveSession;
    assert.equal(snapshot.question?.id, question.id);
    assert.deepEqual(snapshot.flows.map(flow => flow.id), [flowL.id]);
    const stream = await fetch(base + path + "/events", { headers: { "Last-Event-ID": String(observed.seq) } });
    assert.match(stream.headers.get("content-type") ?? "", /text\/event-stream/);
    const reader = stream.body!.getReader();
    let data = "";
    try {
      while (!data.includes(`id: ${snapshot.seq}\n`)) {
        const packet = await reader.read();
        assert(!packet.done);
        data += new TextDecoder().decode(packet.value);
      }
    } finally { await reader.cancel(); }
    const resumed = data.match(/^data: .+$/gm)!.map(line => JSON.parse(line.slice(6)) as LiveEvent);
    assert.deepEqual(resumed.map(event => event.seq), Array.from({ length: snapshot.seq - observed.seq }, (_, i) => observed.seq + i + 1));
    assert(resumed.some(event => event.type === "question.opened"));

    await command({ type: "answer", id: randomUUID(), text: "prueba la M", questionId: question.id });
    const acting = await until(read, session => session.current === "Talla M", "agent did not try the alternate size");
    const variants: LiveSession = await command({ type: "take-control", private: false, id: randomUUID() });
    assert.equal(variants.flows.length, 2);
    assert.equal(variants.flows[1].group, flowL.group);
    assert.equal(variants.flows[1].variant, "M");
    assert.equal(variants.actions.at(-1)?.actor, "agent");
    assert.equal(variants.owner, "human");
    const transitions = store.events(created.id, acting.seq);
    const recorded = transitions.find(event => event.type === "action.observed");
    const ceded = transitions.find(event => event.type === "control.changed" && event.payload.owner === "human");
    assert(recorded && ceded && recorded.seq < ceded.seq);
    await browser!.page.getByRole("button", { name: "Talla L" }).click();
    const handBack = await until(read, session => session.actions.length === 4, "manual capture did not resume");
    assert.equal(handBack.actions.at(-1)?.actor, "human");
    assert.equal(handBack.flows.length, 2);

    const ids = new Set<string>();
    for (const stockL of [false, false, true]) {
      const { id } = await send(`/flows/${flowL.id}/replays`, { revision: 1, stockL });
      assert(!ids.has(id));
      ids.add(id);
      const complete = await until(read, session => session.flows[0].replays.some(item => item.id === id && !["pending", "running"].includes(item.status)),
        "replay did not finish");
      const replay = complete.flows[0].replays.find(item => item.id === id)!;
      assert.equal(replay.status, stockL ? "failed" : "passed");
      if (stockL) assert.match(replay.results[2].actual, /En stock/);
    }

    const imported: LiveSession = await send(path + "/video", {
      gherkin: "# language: es\nCaracterística: Grabación\n  Escenario: Talla agotada\n    Entonces veo Avísame\n",
      recording: "Grabación de la demo", timestamp: "00:02:15",
    });
    const video = imported.flows.at(-1)!;
    assert.equal(video.state, "draft");
    assert.deepEqual(video.revisions[0].steps[0].evidence, []);
    await send(`/flows/${video.id}/contrast`, { flowId: flowL.id });
    await send(`/flows/${video.id}`, { title: "Talla agotada revisada", note: "", approved: true, selected: true }, "PATCH");
    const actionIds = read().actions.map(item => item.id);
    await browser!.page.close();
    const interrupted = await until(read, session => session.status === "interrupted", "browser closure was not reported");
    assert.deepEqual(interrupted.actions.map(item => item.id), actionIds);
    const relaunched = await command({ type: "resume", id: randomUUID() });
    assert.equal(relaunched.owner, "human");
    assert.deepEqual(relaunched.actions.map((item: { id: string }) => item.id), actionIds);
    assert.equal(relaunched.observations.at(-1).title, "Catálogo");
    await command({ type: "finish", id: randomUUID() });
    const exported = await fetch(base + path + "/export");
    assert(exported.ok);
    const zip = unzipSync(new Uint8Array(await exported.arrayBuffer()));
    const feature = strFromU8(zip["scenarios.feature"]);
    assert(new Parser(new AstBuilder(randomUUID), new GherkinClassicTokenMatcher()).parse(feature).feature);
    assert.match(feature, /Esquema del escenario/);
    const manifest = JSON.parse(strFromU8(zip["evidence.json"]));
    const evidence = new Set([...manifest.actions, ...manifest.observations, ...manifest.network].map(item => item.id));
    for (const flow of manifest.flows) for (const revision of flow.revisions) for (const step of revision.steps) {
      assert(step.evidence.length > 0);
      assert(step.evidence.every((id: string) => evidence.has(id)));
    }
    const restored = new LiveStore(dir);
    try { assert.deepEqual(restored.get(created.id), read()); }
    finally { restored.close(); }
  } finally {
    closeStreams();
    server.close();
    await sessions.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("the live panel drives the real application and restores its timeline on reload", { timeout: 35000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "characterize-live-ui-"));
  const reserve = createServer().listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const address = reserve.address();
  assert(address && typeof address === "object");
  await new Promise<void>(resolve => reserve.close(() => resolve()));
  const originalDir = process.env.CHARACTERIZE_DATA_DIR;
  process.env.CHARACTERIZE_DATA_DIR = dir;
  let app: Awaited<ReturnType<typeof startServer>> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    app = await startServer(address.port);
    browser = await chromium.launch({ executablePath: process.env.CHARACTERIZE_CHROMIUM_PATH });
    const page = await browser.newPage({ acceptDownloads: true });
    await page.goto(`http://127.0.0.1:${address.port}/sessions`);
    await expect(page.getByRole("heading", { name: "Preparar sesión" })).toBeVisible();
    await page.getByLabel("Modo").selectOption("assisted");
    await page.getByRole("button", { name: "Preparar sesión" }).click();
    await page.getByRole("button", { name: "Abrir Chromium" }).click();
    await expect(page.getByRole("button", { name: /Consultar una talla agotada/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /Consultar disponibilidad de la talla M/ })).toBeVisible();
    await page.getByRole("button", { name: /Talla L Camiseta CAM-01/ }).click();
    await expect(page.getByRole("heading", { name: "Detalle de evidencia" })).toBeVisible();
    await expect(page.getByText("HTTP 200 · Asociación candidata")).toBeVisible();
    await expect(page.getByRole("listitem").filter({ hasText: "Avísame button" })).toBeVisible();
    await page.getByLabel("Orientar al agente").fill("¿Y la otra?");
    await page.getByRole("button", { name: "Enviar" }).click();
    await expect(page.getByLabel("Respuesta")).toBeVisible();
    await page.reload();
    await expect(page.getByLabel("Respuesta")).toBeVisible();
    await expect(page.getByRole("button", { name: /Consultar una talla agotada/ })).toBeVisible();
    await page.getByRole("button", { name: /Consultar una talla agotada/ }).click();
    await page.getByRole("button", { name: "Reproducir revisión 1" }).click();
    await expect(page.getByText(/Revisión 1 · Correcto/)).toBeVisible({ timeout: 10000 });
    const downloaded = page.waitForEvent("download");
    await page.getByRole("button", { name: "Exportar" }).click();
    assert.match((await downloaded).suggestedFilename(), /^characterize-.+\.zip$/);
    await page.getByRole("button", { name: "Finalizar" }).click();
    await expect(page.getByRole("status").filter({ hasText: /Finalizada/ })).toBeVisible();
  } finally {
    await browser?.close();
    await app?.close();
    if (originalDir === undefined) delete process.env.CHARACTERIZE_DATA_DIR;
    else process.env.CHARACTERIZE_DATA_DIR = originalDir;
    await rm(dir, { recursive: true, force: true });
  }
});
