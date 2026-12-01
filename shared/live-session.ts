import { z } from "zod";
import { providers } from "./model.ts";

export const demoUrl = "http://characterize-demo.test/catalog";
export const demoOrigin = new URL(demoUrl).origin;
export const liveInput = z.object({
  url: z.url({ protocol: /^https?$/ }).max(2048),
  objective: z.string().trim().min(1).max(1000),
  role: z.string().trim().min(1).max(120),
  limits: z.string().trim().max(1000),
  mode: z.enum(["manual", "assisted"]),
  budget: z.number().int().min(1).max(100).default(30),
  allowCart: z.boolean().default(false),
  provider: z.enum(providers).optional(),
});
export type LiveInput = z.infer<typeof liveInput>;

const feedback = z.string().trim().min(1).max(1000);
const commandBody = z.discriminatedUnion("type", [
  z.object({ type: z.literal("start") }),
  z.object({ type: z.literal("pause") }),
  z.object({ type: z.literal("take-control"), private: z.boolean().default(false) }),
  z.object({ type: z.literal("resume") }),
  z.object({ type: z.literal("finish") }),
  z.object({ type: z.literal("guide"), text: feedback }),
  z.object({ type: z.literal("answer"), text: feedback, questionId: z.uuid() }),
]);
export const liveCommand = z.intersection(z.object({ id: z.uuid() }), commandBody);
export type LiveCommand = z.infer<typeof liveCommand>;

export type Owner = "human" | "agent" | "none";
export type LiveControl = { id: string; role: string; name: string };
export type Observation = {
  id: string; screen: string; url: string; title: string; controls: LiveControl[];
  regions: string[]; results: string[]; at: string;
};
export type NetworkEvidence = {
  id: string; method: string; route: string; status: number; startedAt: string; at: string;
  actionId?: string; correlation?: "candidate";
};
export type LiveAction = {
  id: string; actor: "human" | "agent"; label: string;
  control?: { role: string; name: string };
  before?: string; after?: string; network: string[]; startedAt?: string; at: string;
};
export type ReplayStatus = "pending" | "running" | "passed" | "failed" | "blocked";
export type ReplayStep = { keyword: "Dado" | "Cuando" | "Entonces"; text: string; evidence: string[];
  operation?: "product" | "size" | "result"; value?: string };
export type Revision = { number: number; title: string; note: string; steps: ReplayStep[] };
export type Replay = { id: string; revision: number; status: ReplayStatus; at: string; fixture: { stockL: boolean };
  results: { step: number; status: "passed" | "failed" | "blocked"; expected: string; actual: string }[] };
export type Flow = {
  id: string; title: string; origin: "observed" | "video"; state: "draft" | "observed" | "approved";
  selected: boolean; actionIds: string[]; product?: string; variant?: string; group?: string; revisions: Revision[];
  replays: Replay[]; recording?: string; timestamp?: string; importedGherkin?: string;
};
export type Question = { id: string; text: string; actionId?: string };
type LivePayloads = {
  "session.started": { objective: string };
  "session.finished": { reason: string };
  "session.interrupted": { reason: string };
  "control.changed": { owner: Owner; private: boolean; reason?: string };
  "action.started": { label: string };
  "action.observed": { actionId: string; label: string; actor: LiveAction["actor"] };
  "observation.saved": { observationId: string; label: string };
  "network.observed": { networkId: string; label: string };
  "flow.discovered": { flowId: string; label: string };
  "flow.reviewed": { flowId: string; label: string };
  "question.opened": Question;
  "feedback.received": { label: string; questionId?: string };
  "replay.queued": { flowId: string; replayId: string };
  "replay.started": { flowId: string; replayId: string };
  "replay.finished": { flowId: string; replayId: string; label: string };
};
export type LiveEventKind = keyof LivePayloads;
export type LiveEventDraft = { [K in LiveEventKind]: { type: K; payload: LivePayloads[K] } }[LiveEventKind];
export type LiveEvent = LiveEventDraft & { sessionId: string; seq: number; timestamp: string };
export type LiveSession = {
  id: string; input: LiveInput; status: "ready" | "running" | "paused" | "interrupted" | "finished";
  owner: Owner; private: boolean; used: number; seq: number; createdAt: string; current?: string;
  question?: Question; observations: Observation[]; actions: LiveAction[];
  network: NetworkEvidence[]; flows: Flow[];
};
export type LiveMap = { seq: number;
  nodes: { id: string; url: string; title: string; observations: string[]; regions: string[] }[];
  relations: { from: string; to: string; actionId: string; operations: string[] }[];
  operations: { method: string; route: string; networkIds: string[] }[];
};

export function liveMap(session: LiveSession): LiveMap {
  const nodes = new Map<string, LiveMap["nodes"][number]>();
  const operations = new Map<string, LiveMap["operations"][number]>();
  const observations = new Map(session.observations.map(item => [item.id, item.screen]));
  for (const item of session.observations) {
    const node = nodes.get(item.screen) ?? { id: item.screen, url: item.url, title: item.title, observations: [], regions: [] };
    node.observations.push(item.id);
    node.regions = [...new Set([...node.regions, ...item.regions])];
    nodes.set(item.screen, node);
  }
  const relations = session.actions.flatMap(action => {
    const from = action.before && observations.get(action.before);
    const to = action.after && observations.get(action.after);
    return from && to ? [{ from, to, actionId: action.id, operations: action.network }] : [];
  });
  for (const item of session.network) {
    const key = item.method + " " + item.route;
    const operation = operations.get(key) ?? { method: item.method, route: item.route, networkIds: [] };
    operation.networkIds.push(item.id);
    operations.set(key, operation);
  }
  return { seq: session.seq, nodes: [...nodes.values()], relations, operations: [...operations.values()] };
}
