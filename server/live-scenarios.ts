import { randomUUID } from "node:crypto";
import { Parser, AstBuilder, GherkinClassicTokenMatcher } from "@cucumber/gherkin";
import { zipSync, strToU8 } from "fflate";
import { demoOrigin, liveMap, type Flow, type LiveAction, type LiveSession, type Observation, type Replay, type Revision } from "../shared/live-session.ts";
import { LiveBrowser } from "./live-browser.ts";

export function detectFlow(session: LiveSession, action: LiveAction, observation: Observation): Flow | undefined {
  const variant = /^Talla ([ML])$/.exec(action.label)?.[1];
  if (new URL(session.input.url).origin !== demoOrigin) return;
  if (!variant || !action.after || !observation.url.endsWith("/products/{sku}")) return;
  const available = observation.results.includes("En stock");
  if (!available && !(observation.results.includes("Agotada") && observation.controls.some(item => item.name === "Avísame"))) return;
  if (session.flows.some(flow => flow.product === "CAM-01" && flow.variant === variant)) return;
  const product = session.actions.slice().reverse().find(item => item.label === "Ver CAM-01" && item.after);
  const title = available ? `Consultar disponibilidad de la talla ${variant}` : "Consultar una talla agotada";
  const revision: Revision = { number: 1, title, note: "", steps: [
    { keyword: "Dado", text: 'que visito la ficha de "CAM-01" como invitado',
      operation: "product", value: "CAM-01", evidence: [product?.after ?? action.before ?? action.after] },
    { keyword: "Cuando", text: `selecciono la talla "${variant}"`,
      operation: "size", value: variant, evidence: [action.id] },
    { keyword: "Entonces", text: available ? 'veo el estado "En stock"' : 'veo la opción "Avísame"',
      operation: "result", value: available ? "En stock" : "Avísame", evidence: [action.after, ...action.network] },
  ] };
  return { id: randomUUID(), product: "CAM-01", group: "CAM-01", variant, title, origin: "observed", state: "observed",
    selected: true, revisions: [revision], replays: [], actionIds: [...(product ? [product.id] : []), action.id] };
}

export function detectManualFlow(session: LiveSession, action: LiveAction, observation: Observation): Flow | undefined {
  if (new URL(session.input.url).origin === demoOrigin) return;
  const before = session.observations.find(item => item.id === action.before);
  if (!before || before.screen === observation.screen) return;
  const title = `Ir a ${observation.title || observation.url}`;
  if (session.flows.some(flow => flow.title === title)) return;
  return {
    id: randomUUID(), title, origin: "observed", state: "observed", selected: true, replays: [],
    actionIds: [action.id],
    revisions: [{ number: 1, title, note: "", steps: [
      { keyword: "Dado", text: `que estoy en "${before.title || before.url}"`, evidence: [before.id] },
      { keyword: "Cuando", text: `interactúo con "${action.label}"`, evidence: [action.id] },
      { keyword: "Entonces", text: `veo "${observation.title || observation.url}"`, evidence: [observation.id] },
    ] }],
  };
}

export async function replayRevision(session: LiveSession, revision: Revision, replay: Replay, stockL: boolean): Promise<Replay> {
  const results: Replay["results"] = [];
  const result = (status: Replay["status"]): Replay => ({ ...replay, status, results });
  if (new URL(session.input.url).origin !== demoOrigin || revision.steps.some(step => !step.operation)) {
    const index = Math.max(0, revision.steps.findIndex(step => !step.operation));
    results.push({ step: index, status: "blocked", expected: revision.steps[index]?.text ?? "Escenario ejecutable",
      actual: "El catálogo de pasos requiere una observación reproducible en el fixture." });
    return result("blocked");
  }
  let browser: LiveBrowser | undefined;
  try {
    browser = await LiveBrowser.open({ ...session.input, url: `${demoOrigin}/catalog`, allowCart: false },
      { headless: true, stockL });
    for (const [index, step] of revision.steps.entries()) {
      try {
        if (step.operation === "product") {
          await browser.page.getByRole("link", { name: `Ver ${step.value}`, exact: true }).click();
          await browser.page.getByRole("heading", { name: `Camiseta ${step.value}`, exact: true }).waitFor();
        } else if (step.operation === "size") {
          await browser.page.getByRole("button", { name: `Talla ${step.value}`, exact: true }).click();
        } else if (step.operation === "result") {
          const observation = await browser.settled();
          const actual = [...observation.results, ...observation.controls.filter(item => item.name === "Avísame").map(item => item.name)];
          if (!actual.includes(step.value ?? "")) {
            results.push({ step: index, status: "failed", expected: step.text, actual: actual.join(" · ") || observation.title });
            return result("failed");
          }
        }
        results.push({ step: index, status: "passed", expected: step.text, actual: step.value ?? "" });
      } catch {
        results.push({ step: index, status: "failed", expected: step.text, actual: "El control o resultado esperado no apareció." });
        return result("failed");
      }
    }
    return result("passed");
  } catch {
    results.push({ step: 0, status: "blocked", expected: "Chromium y fixture disponibles", actual: "No se pudo iniciar Chromium para el replay." });
    return result("blocked");
  } finally {
    await browser?.close().catch(() => {});
  }
}

const line = (value: string) => value.replace(/\s+/g, " ").trim();
function outlineFor(flows: Flow[]) {
  const variants = flows.filter(flow => flow.origin === "observed" && flow.product === "CAM-01" &&
    flow.group === "CAM-01" && flow.revisions.length === 1 && flow.revisions[0].steps[1]?.operation === "size");
  if (variants.length !== 2 || new Set(variants.map(flow => flow.variant)).size !== 2) return undefined;
  const rows = variants.map(flow => {
    const revision = flow.revisions[0];
    return { talla: flow.variant!, resultado: revision.steps[2].text.slice(4), flowId: flow.id, revision: revision.number };
  });
  return { title: "Consultar disponibilidad por talla", rows };
}

function featureFor(flows: Flow[], outline?: ReturnType<typeof outlineFor>) {
  const combined = new Set(outline?.rows.map(row => row.flowId));
  const scenarios = flows.filter(flow => !combined.has(flow.id)).flatMap(flow => {
    const revision = flow.revisions.at(-1)!;
    return ["", `  Escenario: ${line(revision.title)}`, ...revision.steps.map(step => `    ${step.keyword} ${line(step.text)}`)];
  });
  if (outline) scenarios.push("", `  Esquema del escenario: ${outline.title}`,
    '    Dado que visito la ficha de "CAM-01" como invitado',
    '    Cuando selecciono la talla "<talla>"',
    "    Entonces veo <resultado>", "", "    Ejemplos:", "      | talla | resultado |",
    ...outline.rows.map(row => `      | ${row.talla} | ${row.resultado} |`));
  return ["# language: es", "Característica: Flujos observados", ...scenarios, ""].join("\n");
}

export function exportSession(session: LiveSession) {
  const flows = session.flows.filter(flow => flow.selected && flow.state !== "draft").map(flow => ({
    ...flow, revisions: flow.revisions.filter(revision => revision.steps.every(step => step.evidence.length > 0)),
  }));
  if (!flows.length) throw new Error("Selecciona al menos un escenario con evidencia para exportar.");
  const outline = outlineFor(flows);
  const feature = featureFor(flows, outline);
  parseFeature(feature);
  const actions = session.actions;
  const observations = session.observations;
  const network = session.network;
  const ids = new Set([...actions, ...observations, ...network].map(item => item.id));
  for (const flow of flows) for (const revision of flow.revisions) for (const step of revision.steps)
    if (!step.evidence.length || !step.evidence.every(id => ids.has(id))) throw new Error("Hay pasos sin evidencia resoluble.");
  return Buffer.from(zipSync({
    "scenarios.feature": strToU8(feature),
    "map.json": strToU8(JSON.stringify(liveMap(session), null, 2)),
    "evidence.json": strToU8(JSON.stringify({ sessionId: session.id, flows, outlines: outline ? [outline] : [],
      observations, actions, network }, null, 2)),
  }));
}

function parseFeature(text: string) {
  const document = new Parser(new AstBuilder(randomUUID), new GherkinClassicTokenMatcher()).parse(text);
  if (!document.feature) throw new Error("El archivo Gherkin debe contener una característica.");
  return document.feature;
}

export function importVideo(gherkin: string, recording: string, timestamp?: string): Flow[] {
  const feature = parseFeature(gherkin);
  const scenarios = feature.children.flatMap(child => child.scenario ? [child.scenario]
    : (child.rule?.children ?? []).flatMap(rule => rule.scenario ? [rule.scenario] : []));
  if (!scenarios.length) throw new Error("El archivo Gherkin debe contener algún escenario.");
  return scenarios.map(scenario => {
    let keyword: Revision["steps"][number]["keyword"] = "Dado";
    const steps = scenario.steps.map(step => {
      if (step.keywordType === "Context") keyword = "Dado";
      if (step.keywordType === "Action") keyword = "Cuando";
      if (step.keywordType === "Outcome") keyword = "Entonces";
      return { keyword, text: step.text, evidence: [] };
    });
    return { id: randomUUID(), title: scenario.name, origin: "video", state: "draft", selected: false,
      actionIds: [], revisions: [{ number: 1, title: scenario.name, note: "", steps }],
      replays: [], recording, timestamp, importedGherkin: gherkin };
  });
}
