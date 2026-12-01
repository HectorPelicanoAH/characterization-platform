import { randomUUID } from "node:crypto";
import { demoOrigin, type LiveAction, type LiveCommand, type LiveEventDraft, type LiveInput, type LiveSession, type Observation, type Replay } from "../shared/live-session.ts";
import { LiveBrowser } from "./live-browser.ts";
import type { LivePlanner } from "./live-planner.ts";
import { detectFlow, detectManualFlow, importVideo, replayRevision } from "./live-scenarios.ts";
import { LiveStore } from "./live-store.ts";

type Runtime = {
  browser: LiveBrowser;
  agenda: string[];
  timer?: NodeJS.Timeout;
  planning?: AbortController;
  modelTarget?: { name: string; fingerprint: string };
  manualCapture?: NodeJS.Timeout;
  pendingManual: { name: string; role: string; at: number }[];
};
const stockPlan = ["Ver CAM-01", "Talla L", "Talla M"];
const allowed = new Set([...stockPlan, "Catálogo", "Añadir al carrito", "Vaciar carrito"]);
const controlEvent = (session: LiveSession, reason?: string): LiveEventDraft => ({
  type: "control.changed", payload: { owner: session.owner, private: session.private, reason },
});
const dataEvent = (observation: Observation): LiveEventDraft => ({
  type: "observation.saved", payload: { observationId: observation.id, label: observation.title || observation.url },
});
const fingerprint = (observation: Observation) => JSON.stringify([observation.screen, observation.controls, observation.results]);

export class LiveSessions {
  private readonly runtime = new Map<string, Runtime>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly replayJobs = new Set<Promise<void>>();
  private replayTail = Promise.resolve();
  private closing = false;

  constructor(readonly store: LiveStore, private readonly planner?: LivePlanner,
    private readonly open = LiveBrowser.open) {
    for (const session of store.list()) {
      const events: LiveEventDraft[] = [];
      if (session.status === "running" || session.status === "paused") {
        session.status = "interrupted";
        session.owner = "none";
        session.private = false;
        const reason = session.current ? "Reinicio durante una acción. Comprueba el estado antes de continuar."
          : "La sesión del navegador se interrumpió.";
        delete session.current;
        events.push({ type: "session.interrupted", payload: { reason } });
      }
      for (const flow of session.flows) for (const replay of flow.replays) if (["running", "pending"].includes(replay.status)) {
        replay.status = "blocked";
        replay.results.push({ step: 0, expected: "Replay completo", actual: "El servicio se reinició.", status: "blocked" });
        events.push({ type: "replay.finished", payload: { flowId: flow.id, replayId: replay.id, label: "Replay interrumpido." } });
      }
      if (events.length) store.save(session, events);
    }
  }

  get(id: string) {
    const session = this.store.get(id);
    if (!session) throw new Error("Sesión desconocida.");
    return session;
  }

  create(input: LiveInput) {
    const url = new URL(input.url);
    if (url.username || url.password) throw new Error("La URL no puede incluir credenciales.");
    if (input.mode === "assisted" && url.origin !== demoOrigin) throw new Error("La exploración asistida está disponible en la tienda de demo.");
    if (url.origin === demoOrigin && !["/", "/catalog", "/products/CAM-01"].includes(url.pathname))
      throw new Error("El punto de partida del fixture debe ser el catálogo o CAM-01.");
    const session: LiveSession = { id: randomUUID(), input: { ...input, url: url.href },
      status: "ready", owner: "none", private: false, used: 0, seq: 0, createdAt: new Date().toISOString(),
      actions: [], observations: [], network: [], flows: [] };
    return this.store.save(session, []);
  }

  private serial<T>(id: string, work: () => T | Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(work);
    this.locks.set(id, next);
    void next.finally(() => { if (this.locks.get(id) === next) this.locks.delete(id); }).catch(() => {});
    return next;
  }

  command(id: string, command: LiveCommand) {
    return this.serial(id, async () => {
      const session = this.get(id);
      if (this.closing) throw new Error("El servicio está cerrando.");
      if (this.store.hasCommand(id, command.id)) return session;
      let active = this.runtime.get(id);
      const events: LiveEventDraft[] = [];
      switch (command.type) {
        case "start":
        case "resume": {
          if (command.type === "start" && session.status !== "ready") throw new Error("La sesión ya se inició.");
          if (command.type === "resume" && !["running", "paused", "interrupted"].includes(session.status))
            throw new Error("Esta sesión no se puede reanudar.");
          if (command.type === "resume" && session.status === "running" && session.owner !== "human")
            throw new Error("La exploración ya está en curso.");
          const wasPrivate = session.private;
          const recovering = session.status === "interrupted";
          active ??= await this.launch(session);
          if (wasPrivate && !active.browser.inScope()) throw new Error("Vuelve a la aplicación objetivo antes de reactivar la captura.");
          session.status = "running";
          session.private = false;
          session.owner = (session.input.mode === "assisted" || active.agenda.length > 0) && !recovering ? "agent" : "human";
          if (command.type === "start") {
            if (session.input.mode === "assisted") active.agenda = this.initialAgenda(session.input);
            events.push({ type: "session.started", payload: { objective: session.input.objective } });
          }
          await active.browser.setCapture(true, session.owner === "human");
          try {
            if (wasPrivate) await active.browser.page.waitForLoadState("domcontentloaded");
            const observation = await active.browser.observe();
            session.observations.push(observation);
            events.push(controlEvent(session, recovering ? "Contexto nuevo desde el punto de partida." : undefined), dataEvent(observation));
          } catch (error) {
            if (command.type === "resume") await this.interrupt(id, active);
            else await this.closeBrowser(id);
            throw error;
          }
          break;
        }
        case "take-control":
        case "pause": {
          if (!active || !["running", "paused"].includes(session.status)) throw new Error("No hay navegador activo.");
          if (session.private && command.type === "take-control" && !command.private && !active.browser.inScope())
            throw new Error("Vuelve a la aplicación objetivo antes de reactivar la captura.");
          this.cancelWork(active);
          if (!session.private && !commandHasPrivacy(command)) await this.flushManual(session, active);
          session.private = commandHasPrivacy(command) || (command.type === "pause" && session.private);
          session.status = command.type === "pause" ? "paused" : "running";
          session.owner = command.type === "pause" ? "none" : "human";
          await active.browser.setCapture(!session.private && session.owner === "human", session.owner === "human", session.private);
          events.push(controlEvent(session, command.type === "pause" ? "Sesión en pausa." : undefined));
          break;
        }
        case "finish":
          if (session.status === "finished") throw new Error("La sesión ya terminó.");
          if (active && !session.private) await this.flushManual(session, active);
          session.status = "finished";
          session.owner = "none";
          session.private = false;
          delete session.question;
          await this.closeBrowser(id);
          events.push(controlEvent(session), { type: "session.finished", payload: { reason: "Finalizada por el operador." } });
          break;
        case "guide":
        case "answer": {
          if (!active || session.private || !["running", "paused"].includes(session.status))
            throw new Error("Reanuda la captura antes de orientar al agente.");
          if (new URL(session.input.url).origin !== demoOrigin) throw new Error("La orientación automática requiere el fixture.");
          if (command.type === "answer" && session.question?.id !== command.questionId)
            throw new Error("La pregunta ya no está pendiente.");
          await this.flushManual(session, active);
          this.cancelWork(active);
          const questionId = session.question?.id;
          delete session.question;
          events.push({ type: "feedback.received", payload: { label: command.text, questionId } });
          const observation = session.observations.at(-1);
          const agenda = this.interpret(command.text, observation);
          if (agenda) {
            active.agenda = [...new Set([...agenda, ...active.agenda])];
            session.owner = "agent";
            session.status = "running";
            await active.browser.setCapture(true, false);
            events.push(controlEvent(session));
          } else if (session.input.provider && this.planner && observation) {
            this.askPlanner(session, active, observation, command.text);
          } else {
            events.push(this.question(session, "¿Quieres que compruebe la talla M o la talla L de CAM-01?"));
          }
          break;
        }
      }
      this.store.save(session, events, command.id);
      if (command.type === "start" && session.owner === "agent" && session.input.provider && this.planner && active?.agenda.length) {
        this.askPlanner(session, active, session.observations.at(-1)!, session.input.objective, true);
      }
      if (active) this.schedule(id, active);
      return session;
    });
  }

  private initialAgenda(input: LiveInput) {
    if (/\b(?:solo|solamente)\s+(?:el\s+)?cat[aá]logo\b/i.test(input.objective)) return [];
    const preferred = this.interpret(input.objective);
    return preferred ? [...new Set([...preferred, ...stockPlan])] : [...stockPlan];
  }

  private interpret(text: string, observation?: Observation): string[] | undefined {
    const size = /(?:\btalla\s+|\bla\s+)([ml])\b|^([ml])$/i.exec(text.trim());
    const variant = size ? (size[1] || size[2]).toUpperCase()
      : /\bagotad[ao]\b/i.test(text) ? "L" : /\bcon stock\b/i.test(text) ? "M" : undefined;
    if (!variant) return undefined;
    return observation?.url.endsWith("/products/{sku}") ? [`Talla ${variant}`] : ["Ver CAM-01", `Talla ${variant}`];
  }

  private question(session: LiveSession, text: string): LiveEventDraft {
    session.question = { id: randomUUID(), text, actionId: session.actions.at(-1)?.id };
    return { type: "question.opened", payload: session.question };
  }

  private askPlanner(session: LiveSession, active: Runtime, observation: Observation, text: string, initial = false) {
    const controller = new AbortController();
    active.planning = controller;
    const plan = this.planner!(session, observation, text, controller.signal).catch(() => undefined);
    void plan.then(value => this.serial(session.id, async () => {
      if (controller.signal.aborted || this.runtime.get(session.id) !== active) return;
      delete active.planning;
      const current = this.get(session.id);
      const events: LiveEventDraft[] = [];
      const control = observation.controls.find(control => control.id === value?.control);
      if (value?.type === "click" && control && allowed.has(control.name) && current.observations.at(-1)?.id === observation.id) {
        active.agenda = [control.name, ...active.agenda.filter(name => name !== control.name)];
        active.modelTarget = { name: control.name, fingerprint: fingerprint(observation) };
        current.status = "running";
        current.owner = "agent";
        await active.browser.setCapture(true, false);
        events.push(controlEvent(current));
      } else if (value?.type === "finished") {
        active.agenda = [];
      } else if (value?.type === "question" || !initial) {
        events.push(this.question(current, value?.type === "question" && value.question
          ? value.question.slice(0, 500) : "¿Qué talla de CAM-01 quieres comprobar, M o L?"));
      }
      this.store.save(current, events);
      this.schedule(session.id, active);
    })).catch(() => {});
  }

  private async launch(session: LiveSession) {
    if (this.runtime.size) throw new Error("Finaliza la otra sesión activa antes de abrir un navegador.");
    const active: Runtime = { browser: undefined!, agenda: [], pendingManual: [] };
    this.runtime.set(session.id, active);
    try {
      const captureManual = (capture: Runtime["pendingManual"][number]) => {
        active.pendingManual.push(capture);
        if (active.manualCapture) return;
        active.manualCapture = setTimeout(() => {
          delete active.manualCapture;
          void this.serial(session.id, async () => this.flushManual(this.get(session.id), active)).catch(() => {});
        }, 60);
      };
      active.browser = await this.open(session.input, {
        manual: captureManual,
        navigation: () => {
          if (active.pendingManual.length) return;
          captureManual({ name: "Navegación", role: "navigation", at: Date.now() });
        },
        disconnected: () => {
          void this.serial(session.id, () => this.interrupt(session.id, active)).catch(() => {});
        },
      });
      return active;
    } catch (error) {
      this.runtime.delete(session.id);
      throw error;
    }
  }

  private async interrupt(id: string, active: Runtime) {
    if (this.runtime.get(id) !== active) return;
    this.runtime.delete(id);
    this.cancelWork(active);
    if (active.manualCapture) clearTimeout(active.manualCapture);
    const session = this.get(id);
    session.status = "interrupted";
    session.owner = "none";
    session.private = false;
    const reason = session.current ? "Chromium se cerró durante una acción. Revisa su efecto antes de reintentar."
      : "Chromium se cerró. Puedes abrir un contexto nuevo desde el punto de partida.";
    delete session.current;
    this.store.save(session, [{ type: "session.interrupted", payload: { reason } }, controlEvent(session)]);
    await active.browser?.close().catch(() => {});
  }

  private cancelWork(active: Runtime) {
    if (active.timer) clearTimeout(active.timer);
    delete active.timer;
    active.planning?.abort();
    delete active.planning;
    if (active.modelTarget) active.agenda = active.agenda.filter(name => name !== active.modelTarget!.name);
    delete active.modelTarget;
  }

  private async closeBrowser(id: string) {
    const active = this.runtime.get(id);
    if (!active) return;
    this.runtime.delete(id);
    this.cancelWork(active);
    if (active.manualCapture) clearTimeout(active.manualCapture);
    await active.browser?.close().catch(() => {});
  }

  private async flushManual(session: LiveSession, active: Runtime) {
    if (this.runtime.get(session.id) !== active || !active.pendingManual.length) return;
    const pending = active.pendingManual.splice(0);
    const captures = pending.some(item => item.role !== "navigation") ? pending.filter(item => item.role !== "navigation") : pending.slice(-1);
    if (session.owner !== "human" || session.private) return;
    const capture = captures.at(-1)!;
    const recordWithoutObservation = (items: Runtime["pendingManual"]) => {
      if (!items.length) return;
      const partial = items.map(item => ({
        id: randomUUID(), actor: "human" as const, label: item.name, control: { role: item.role, name: item.name },
        network: [], at: new Date(item.at).toISOString(),
      }));
      session.actions.push(...partial);
      this.store.save(session, partial.map(item => ({ type: "action.observed", payload: {
        actionId: item.id, label: item.label + " (sin observación posterior individual)", actor: item.actor,
      } })));
    };
    recordWithoutObservation(captures.slice(0, -1));
    let after: Observation;
    try { after = await active.browser.settled(); }
    catch { return recordWithoutObservation([capture]); }
    this.record(session, active, "human", capture, capture.at, after);
  }

  private record(session: LiveSession, active: Runtime, actor: LiveAction["actor"], control: { name: string; role: string },
    since: number, after: Observation) {
    const id = randomUUID();
    const label = control.name;
    const network = active.browser.takeNetwork(since - (actor === "human" ? 50 : 0), id);
    const action: LiveAction = { id, actor, label, control: { name: label, role: control.role }, before: session.observations.at(-1)?.id,
      after: after.id, network: network.filter(item => item.actionId === id).map(item => item.id),
      startedAt: new Date(since).toISOString(), at: new Date().toISOString() };
    session.observations.push(after);
    session.actions.push(action);
    session.network.push(...network);
    delete session.current;
    const events: LiveEventDraft[] = [{ type: "action.observed", payload: { actionId: id, actor, label } }, dataEvent(after)];
    for (const item of network) events.push({ type: "network.observed", payload: {
      networkId: item.id, label: `${item.method} ${item.route} · ${item.status}`,
    } });
    const flow = detectFlow(session, action, after) ?? detectManualFlow(session, action, after);
    if (flow) {
      session.flows.push(flow);
      events.push({ type: "flow.discovered", payload: { flowId: flow.id, label: flow.title } });
    }
    this.store.save(session, events);
  }

  private schedule(id: string, active: Runtime) {
    if (this.closing || active.timer || active.planning || this.runtime.get(id) !== active) return;
    const session = this.get(id);
    if (session.owner !== "agent" || session.status !== "running" || session.question) return;
    active.timer = setTimeout(() => {
      delete active.timer;
      void this.serial(id, () => this.tick(id, active)).catch(() => {});
    }, 350);
  }

  private async tick(id: string, active: Runtime) {
    if (this.closing || this.runtime.get(id) !== active || active.planning) return;
    const session = this.get(id);
    if (session.owner !== "agent" || session.status !== "running" || session.question) return;
    const returnControl = async (reason: string) => {
      session.owner = "human";
      await active.browser.setCapture(true, true);
      this.store.save(session, [controlEvent(session, reason)]);
    };
    if (session.used >= session.input.budget) {
      active.agenda = [];
      return returnControl("Presupuesto agotado. El mapa parcial está listo para revisar.");
    }
    let name = active.agenda.shift();
    let before: Observation;
    try { before = await active.browser.observe(); }
    catch {
      await this.interrupt(id, active);
      return;
    }
    if (name === "Ver CAM-01" && before.url.endsWith("/products/{sku}")) name = active.agenda.shift();
    if (!name) return returnControl("Exploración del alcance completada.");
    if (active.modelTarget) {
      const target = active.modelTarget;
      delete active.modelTarget;
      if (target.name === name && target.fingerprint !== fingerprint(before)) {
        session.observations.push(before);
        session.owner = "human";
        await active.browser.setCapture(true, true);
        return this.store.save(session, [controlEvent(session), dataEvent(before), this.question(session,
          "La pantalla cambió desde la propuesta anterior. ¿Qué quieres comprobar en la pantalla actual?")]);
      }
    }
    const control = before.controls.find(item => item.name === name);
    if (!control || !allowed.has(control.name) || (!session.input.allowCart && control.name.endsWith("carrito"))) {
      session.owner = "human";
      await active.browser.setCapture(true, true);
      return this.store.save(session, [controlEvent(session), this.question(session,
        `No encuentro «${name}» en la pantalla actual. ¿Qué talla quieres comprobar tras abrir CAM-01?`)]);
    }
    const previous = session.observations.at(-1);
    if (previous?.screen !== before.screen || JSON.stringify(previous?.controls) !== JSON.stringify(before.controls)) {
      session.observations.push(before);
      this.store.save(session, [dataEvent(before)]);
    }
    const size = /^Talla ([ML])$/.exec(name)?.[1];
    if (size && new RegExp(`(?:no|sin|evita|excluye)\\s+(?:la\\s+)?(?:talla\\s+)?${size}\\b`, "i").test(session.input.limits)) {
      this.schedule(id, active);
      return;
    }
    session.used++;
    session.current = name;
    this.store.save(session, [{ type: "action.started", payload: { label: name } }]);
    const started = Date.now();
    try {
      await active.browser.press(control);
      this.record(session, active, "agent", control, started, await active.browser.settled());
    } catch {
      if (active.browser.page.isClosed()) await this.interrupt(id, active);
      else {
        delete session.current;
        session.owner = "human";
        await active.browser.setCapture(true, true);
        this.store.save(session, [controlEvent(session), this.question(session,
          `El resultado de «${name}» es incierto. Comprueba el navegador antes de repetir la acción.`)]);
      }
    }
    this.schedule(id, active);
  }

  private findFlow(id: string) {
    const session = this.store.list().find(session => session.flows.some(flow => flow.id === id));
    if (!session) throw new Error("Flujo desconocido.");
    return session.id;
  }

  review(id: string, edit: { title: string; note: string; selected: boolean; approved: boolean; group?: string }) {
    const sessionId = this.findFlow(id);
    return this.serial(sessionId, () => {
      const session = this.get(sessionId);
      const flow = session.flows.find(flow => flow.id === id)!;
      if (flow.state === "draft" && (edit.approved || edit.selected))
        throw new Error("El borrador necesita observaciones antes de aprobarse o exportarse.");
      const previous = flow.revisions.at(-1)!;
      if (previous.title !== edit.title || previous.note !== edit.note) {
        flow.revisions.push({ ...previous, number: previous.number + 1, title: edit.title, note: edit.note });
      }
      flow.title = edit.title;
      flow.selected = edit.selected;
      if (edit.group !== undefined) flow.group = edit.group;
      if (flow.state !== "draft") flow.state = edit.approved ? "approved" : "observed";
      return this.store.save(session, [{ type: "flow.reviewed", payload: { flowId: id, label: flow.title } }]);
    });
  }

  import(id: string, input: { gherkin: string; recording: string; timestamp?: string }) {
    return this.serial(id, () => {
      const session = this.get(id);
      const flows = importVideo(input.gherkin, input.recording, input.timestamp);
      session.flows.push(...flows);
      return this.store.save(session, flows.map(flow => ({ type: "flow.discovered", payload: { flowId: flow.id, label: flow.title } })));
    });
  }

  contrast(id: string, observedId: string) {
    const sessionId = this.findFlow(id);
    return this.serial(sessionId, () => {
      const session = this.get(sessionId);
      const flow = session.flows.find(flow => flow.id === id)!;
      const observed = session.flows.find(flow => flow.id === observedId && flow.origin === "observed");
      if (flow.state !== "draft" || flow.origin !== "video" || !observed) throw new Error("Selecciona un flujo observado de la sesión.");
      const draft = flow.revisions.at(-1)!;
      const recorded = observed.revisions.at(-1)!;
      flow.actionIds = [...observed.actionIds];
      flow.product = observed.product;
      flow.group = observed.group;
      flow.variant = observed.variant;
      flow.state = "observed";
      flow.revisions.push({ ...draft, number: draft.number + 1, steps: recorded.steps,
        note: `Contrastado por QA con «${observed.title}». Se usan sus pasos y evidencias observadas.` });
      return this.store.save(session, [{ type: "flow.reviewed", payload: { flowId: id, label: flow.title } }]);
    });
  }

  replay(id: string, revisionNumber: number, stockL: boolean) {
    const sessionId = this.findFlow(id);
    return this.serial(sessionId, () => {
      const session = this.get(sessionId);
      const flow = session.flows.find(flow => flow.id === id)!;
      const revision = flow.revisions.find(item => item.number === revisionNumber);
      if (!revision) throw new Error("Revisión desconocida.");
      if (this.closing) throw new Error("El servicio está cerrando.");
      if (flow.replays.some(item => ["pending", "running"].includes(item.status))) throw new Error("El flujo ya tiene un replay en cola.");
      const replay: Replay = { id: randomUUID(), revision: revisionNumber, status: "pending",
        at: new Date().toISOString(), fixture: { stockL }, results: [] };
      flow.replays.push(replay);
      this.store.save(session, [{ type: "replay.queued", payload: { flowId: id, replayId: replay.id } }]);
      const job = this.replayTail.then(async () => {
        await this.serial(sessionId, () => {
          const current = this.get(sessionId);
          const saved = current.flows.find(item => item.id === id)!.replays.find(item => item.id === replay.id)!;
          saved.status = "running";
          this.store.save(current, [{ type: "replay.started", payload: { flowId: id, replayId: replay.id } }]);
        });
        return replayRevision(session, revision, replay, stockL);
      }).then(result => this.serial(sessionId, () => {
        const current = this.get(sessionId);
        const saved = current.flows.find(item => item.id === id)!;
        const index = saved.replays.findIndex(item => item.id === result.id);
        saved.replays[index] = result;
        this.store.save(current, [{ type: "replay.finished", payload: { flowId: id, replayId: result.id, label: result.status } }]);
      }));
      this.replayTail = job.catch(() => {});
      this.replayJobs.add(job);
      void job.finally(() => this.replayJobs.delete(job)).catch(() => {});
      return replay;
    });
  }

  async close() {
    this.closing = true;
    await Promise.allSettled([...this.locks.values()]);
    await Promise.allSettled([...this.replayJobs]);
    await Promise.all([...this.runtime.entries()].map(([id, active]) => this.interrupt(id, active)));
    this.store.close();
  }
}

function commandHasPrivacy(command: LiveCommand) {
  return command.type === "take-control" && command.private;
}
