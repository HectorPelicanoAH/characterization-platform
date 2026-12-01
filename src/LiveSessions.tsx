import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ArrowDownToLine, ArrowLeft, ArrowRight, CircleDot, Play } from "lucide-react";
import { demoOrigin, demoUrl, liveMap, type Flow, type LiveCommand, type LiveEvent, type LiveInput, type LiveSession, type Observation } from "../shared/live-session";
import type { Account } from "../shared/model";
import "./live-sessions.css";

const headers = { "X-Characterize": "1" };
async function request<T>(path: string, method = "GET", data?: unknown): Promise<T> {
  const response = await fetch("/api" + path, { method,
    headers: data === undefined ? headers : { ...headers, "Content-Type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data) });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? "No se pudo completar la operación.");
  return body;
}

type Summary = { id: string; objective: string; status: LiveSession["status"]; createdAt: string };
const statusNames: Record<LiveSession["status"], string> = {
  ready: "Preparada", running: "En curso", paused: "En pausa", interrupted: "Interrumpida", finished: "Finalizada",
};
const reviewNames = { draft: "Pendiente de observar", observed: "Observado", approved: "Aprobado por QA" };
const replayNames = { pending: "Pendiente", running: "En curso", passed: "Correcto", failed: "Fallido", blocked: "Bloqueado" };
const providerName = { codex: "Codex", claude: "Claude", copilot: "GitHub Copilot" };
type Command = LiveCommand extends infer T ? T extends LiveCommand ? Omit<T, "id"> : never : never;
const initial: LiveInput = {
  url: demoUrl, objective: "Haz un smoke del catálogo y profundiza en la ficha de producto.",
  role: "Invitado", limits: "Terminar antes de comprar", mode: "manual", budget: 30, allowCart: false,
};

function useStream(id: string, refresh: (session: LiveSession) => void) {
  const [events, setEvents] = useState<LiveEvent[]>([]);
  const [online, setOnline] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let cursor = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const path = "/api/sessions/" + id;
    const update = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void request<LiveSession>("/sessions/" + id).then(session => {
          if (!controller.signal.aborted) refresh(session);
        }).catch(() => {});
      }, 50);
    };
    async function consume() {
      while (!controller.signal.aborted) {
        let reader: ReadableStreamDefaultReader<string> | undefined;
        try {
          const response = await fetch(path + "/events", {
            headers: { ...headers, "Last-Event-ID": String(cursor) }, signal: controller.signal,
          });
          if (!response.ok || !response.body) throw new Error("Conexión interrumpida");
          setOnline(true);
          update();
          reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
          let buffer = "";
          while (!controller.signal.aborted) {
            const chunk = await reader.read();
            if (chunk.done) break;
            buffer += chunk.value;
            const frames = buffer.split("\n\n");
            buffer = frames.pop() ?? "";
            const batch: LiveEvent[] = [];
            for (const frame of frames) {
              const payload = frame.split("\n").find(line => line.startsWith("data: "));
              if (!payload) continue;
              const event: LiveEvent = JSON.parse(payload.slice(6));
              if (event.seq <= cursor) continue;
              cursor = event.seq;
              batch.push(event);
            }
            if (batch.length) { setEvents(old => [...old, ...batch]); update(); }
          }
        } catch { /* The persisted cursor is reused on the next connection. */ }
        finally { void reader?.cancel().catch(() => {}); }
        if (controller.signal.aborted) break;
        setOnline(false);
        await new Promise(resolve => setTimeout(resolve, 750));
      }
    }
    void consume();
    return () => { controller.abort(); if (timer) clearTimeout(timer); };
  }, [id, refresh]);
  return { events, online };
}

export function LiveSessions({ accounts }: { accounts: Account[] }) {
  const [sessions, setSessions] = useState<Summary[]>([]);
  const [selection, setSelection] = useState(() => localStorage.getItem("characterize.liveSession") ?? "");
  const [input, setInput] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  function choose(id: string) {
    setError("");
    setSelection(id);
    if (id) localStorage.setItem("characterize.liveSession", id);
    else localStorage.removeItem("characterize.liveSession");
  }
  useEffect(() => {
    if (selection) return;
    void request<Summary[]>("/sessions").then(setSessions).catch(error => setError(error.message));
  }, [selection]);
  async function create(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try { choose((await request<LiveSession>("/sessions", "POST", input)).id); }
    catch (error) { setError(String((error as Error).message)); }
    finally { setBusy(false); }
  }
  if (selection) return <SessionDetail key={selection} id={selection} back={() => choose("")} />;
  return <section className="live-workspace">
    <div className="live-heading"><h1>Sesiones en vivo</h1><p>Observa un recorrido en Chromium y comprueba qué evidencia respalda cada escenario.</p></div>
    {error && <p role="alert" className="live-error">{error}</p>}
    <div className="live-setup">
      <form className="live-panel live-form" onSubmit={create}>
        <h2>Preparar sesión</h2>
        <label>URL inicial<input type="url" required value={input.url} onChange={event => setInput({ ...input, url: event.target.value })} /></label>
        <label>Objetivo<textarea required maxLength={1000} value={input.objective} onChange={event => setInput({ ...input, objective: event.target.value })} /></label>
        <div className="live-pair">
          <label>Rol<input required maxLength={120} value={input.role} onChange={event => setInput({ ...input, role: event.target.value })} /></label>
          <label>Presupuesto automático<input required type="number" min={1} max={100} value={input.budget}
            onChange={event => setInput({ ...input, budget: event.target.valueAsNumber })} /></label>
        </div>
        <label>Límites<input maxLength={1000} value={input.limits} onChange={event => setInput({ ...input, limits: event.target.value })} /></label>
        <div className="live-pair">
          <label>Modo<select value={input.mode} onChange={event => setInput({ ...input, mode: event.target.value as LiveInput["mode"] })}>
            <option value="manual">Mostrar recorrido</option><option value="assisted">Dejar explorar</option>
          </select></label>
          <label>Interpretar instrucciones con<select value={input.provider ?? ""} onChange={event =>
            setInput({ ...input, provider: (event.target.value || undefined) as LiveInput["provider"] })}>
            <option value="">Guion de la demo</option>
            {accounts.filter(account => account.connected).map(account => <option key={account.id} value={account.id}>{providerName[account.id]}</option>)}
          </select></label>
        </div>
        <label className="live-check"><input type="checkbox" checked={input.allowCart}
          onChange={event => setInput({ ...input, allowCart: event.target.checked })} /> Permitir cambios reversibles de carrito en la demo</label>
        <button className="live-primary" disabled={busy}>Preparar sesión <ArrowRight size={16} /></button>
      </form>
      <aside className="live-panel"><h2>Sesiones guardadas</h2>
        {sessions.length === 0 && <p className="live-muted">Todavía no hay sesiones.</p>}
        <ul className="live-list">{sessions.map(session => <li key={session.id}>
          <button className="live-row" onClick={() => choose(session.id)}><span>{session.objective}</span><small>{statusNames[session.status]}</small></button>
        </li>)}</ul>
      </aside>
    </div>
  </section>;
}

function SessionDetail({ id, back }: { id: string; back: () => void }) {
  const [session, setSession] = useState<LiveSession>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [instruction, setInstruction] = useState("");
  const [flowId, setFlowId] = useState("");
  const [evidenceId, setEvidenceId] = useState("");
  const [recording, setRecording] = useState("");
  const [timestamp, setTimestamp] = useState("");
  const [gherkin, setGherkin] = useState("");
  const refresh = useCallback((incoming: LiveSession) => {
    setSession(previous => !previous || incoming.seq >= previous.seq ? incoming : previous);
  }, []);
  const { events, online } = useStream(id, refresh);
  const path = "/sessions/" + id;
  useEffect(() => {
    let active = true;
    void request<LiveSession>("/sessions/" + id).then(value => {
      if (active) refresh(value);
    }).catch(error => { if (active) setError(error.message); });
    return () => { active = false; };
  }, [id, refresh]);

  async function act(work: () => Promise<unknown>) {
    setError("");
    setBusy(true);
    try { await work(); }
    catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }
  const command = (command: Command) => act(async () => {
    const value = await request<LiveSession>(path + "/commands", "POST", { id: crypto.randomUUID(), ...command });
    refresh(value);
    if (command.type === "guide" || command.type === "answer") setInstruction("");
  });
  async function download() {
    const response = await fetch("/api" + path + "/export", { headers });
    if (!response.ok) throw new Error((await response.json()).error);
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = `characterize-${id}.zip`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  if (!session) return <section className="live-workspace">
    <button className="live-button" onClick={back}><ArrowLeft size={16} /> Sesiones</button>
    <p role={error ? "alert" : "status"}>{error || "Cargando sesión…"}</p>
  </section>;
  const map = liveMap(session);
  const flow = session.flows.find(flow => flow.id === flowId);
  const network = session.network.find(item => item.id === evidenceId);
  const action = session.actions.find(item => item.id === evidenceId || item.id === network?.actionId);
  const observation = session.observations.find(item => item.id === (action?.after ?? evidenceId));
  const before = session.observations.find(item => item.id === action?.before);
  const fixture = new URL(session.input.url).origin === demoOrigin;
  const canGuide = fixture && !session.private && ["running", "paused"].includes(session.status);
  const active = ["running", "paused"].includes(session.status);
  const last = session.observations.at(-1);
  return <section className="live-workspace">
    <header className="live-session-head">
      <div className="live-heading">
        <button className="live-link" onClick={back}><ArrowLeft size={16} /> Sesiones</button>
        <h1>{session.input.objective}</h1>
        <p>{session.input.role} · {session.input.limits || "Alcance de la sesión"} · {session.used}/{session.input.budget} acciones automáticas</p>
        <p className="live-state" role="status"><CircleDot size={15} /> {statusNames[session.status]} · Control {session.owner === "human" ? "humano" : session.owner === "agent" ? "del agente" : "en espera"}
          {session.private ? " · Captura suspendida" : ""}{online ? "" : " · Reconectando"}
          {session.current ? ` · ${session.current}` : ""}</p>
      </div>
      <div className="live-actions">
        {session.status === "ready" && <button className="live-primary" disabled={busy} onClick={() => void command({ type: "start" })}><Play size={16} /> Abrir Chromium</button>}
        {active && <button className="live-button" disabled={busy} onClick={() => void command({ type: "take-control", private: false })}>Tomar el control</button>}
        {active && !session.private && <button className="live-button" disabled={busy} onClick={() => void command({ type: "take-control", private: true })}>Acceso privado</button>}
        {session.status === "running" && <button className="live-button" disabled={busy} onClick={() => void command({ type: "pause" })}>Pausar</button>}
        {(session.status === "paused" || session.status === "interrupted" || (session.status === "running" && session.owner === "human")) &&
          <button className="live-button" disabled={busy} onClick={() => void command({ type: "resume" })}>{session.private ? "Reactivar captura" : "Reanudar"}</button>}
        {session.status !== "finished" && <button className="live-button" disabled={busy} onClick={() => void command({ type: "finish" })}>Finalizar</button>}
        <button className="live-button" disabled={busy || !session.flows.some(item => item.selected && item.state !== "draft")}
          onClick={() => void act(download)}><ArrowDownToLine size={16} /> Exportar</button>
      </div>
    </header>
    {error && <p role="alert" className="live-error">{error}</p>}
    <div className="live-columns">
      <aside className="live-panel">
        <h2>Flujos</h2>
        {session.flows.length === 0 && <p className="live-muted">Aún no se ha observado un flujo completo.</p>}
        <ul className="live-list">{session.flows.map(item => <li key={item.id}>
          <button className="live-row" aria-pressed={flowId === item.id} onClick={() => { setFlowId(item.id); setEvidenceId(""); }}>
            <span>{item.title}</span><small>{[item.group ?? item.product, item.variant && `Talla ${item.variant}`, reviewNames[item.state]].filter(Boolean).join(" · ")}</small>
          </button>
        </li>)}</ul>
        <details className="live-import">
          <summary>Importar Gherkin de vídeo</summary>
          <form className="live-form" onSubmit={event => {
            event.preventDefault();
            void act(async () => {
              refresh(await request<LiveSession>(path + "/video", "POST", { gherkin, recording, timestamp }));
              setGherkin(""); setRecording(""); setTimestamp("");
            });
          }}>
            <label>Referencia de grabación<input value={recording} required maxLength={1000} onChange={event => setRecording(event.target.value)} /></label>
            <label>Marca de tiempo<input value={timestamp} maxLength={80} onChange={event => setTimestamp(event.target.value)} placeholder="00:02:15" /></label>
            <label>Gherkin<textarea value={gherkin} required maxLength={40000} onChange={event => setGherkin(event.target.value)} /></label>
            <button className="live-button" disabled={busy}>Importar borrador</button>
          </form>
        </details>
      </aside>
      <div className="live-center">
        <section className="live-panel">
          <h2>Mapa observado</h2>
          {map.nodes.length === 0 ? <p className="live-muted">Abre Chromium para registrar la primera pantalla.</p> : <>
            <ul className="live-list live-nodes">{map.nodes.map(node => <li key={node.id}><button className="live-row"
              onClick={() => setEvidenceId(node.observations.at(-1)!)}><span>{node.title || node.url}</span><small>{new URL(node.url).pathname}</small></button></li>)}</ul>
            <h3>Transiciones</h3>
            {map.relations.length === 0 && <p className="live-muted">Todavía no hay transiciones.</p>}
            <ul className="live-list">{map.relations.map(edge => {
              const item = session.actions.find(action => action.id === edge.actionId)!;
              const destination = map.nodes.find(node => node.id === edge.to)!;
              return <li key={edge.actionId}><button className="live-row" aria-pressed={evidenceId === item.id} onClick={() => setEvidenceId(item.id)}>
                <span>{item.label} <ArrowRight size={13} /> {destination.title}</span><small>{item.actor === "human" ? "Humano" : "Agente"}</small>
              </button></li>;
            })}</ul>
            {map.operations.length > 0 && <><h3>Operaciones API</h3>
              <ul className="live-list">{map.operations.map(item => <li key={item.method + item.route}>
                <button className="live-row" onClick={() => setEvidenceId(item.networkIds.at(-1)!)}>
                  <span>{item.method} {item.route}</span><small>{item.networkIds.length} observaciones</small>
                </button>
              </li>)}</ul></>}
          </>}
        </section>
        {(observation ?? last) && <section className="live-panel">
          <h2>{observation || action ? "Detalle de evidencia" : "Última observación"}</h2>
          {action && <p><strong>{action.label}</strong> · {action.actor === "human" ? "Humano" : "Agente"}</p>}
          {before && <details><summary>Observación anterior</summary><ObservationDetails observation={before} /></details>}
          {action && !observation ? <p className="live-muted">Este paso no tiene una observación posterior individual.</p>
            : <ObservationDetails observation={(observation ?? last)!} />}
          {action && <><h3>Llamadas observadas</h3>
            {action.network.length === 0 && <p className="live-muted">Sin operaciones API registradas.</p>}
            <ul className="live-list">{session.network.filter(item => action.network.includes(item.id)).map(item =>
              <li key={item.id}><button className="live-row" onClick={() => setEvidenceId(item.id)}>
                <span>{item.method} {item.route}</span><small>HTTP {item.status} · Asociación candidata</small>
              </button></li>)}</ul></>}
          {network && <p><button className="live-link" onClick={() => setEvidenceId(network.actionId ?? "")}>Volver al paso</button> · {new Date(network.at).toLocaleTimeString()}</p>}
        </section>}
        {flow && <FlowReview key={flow.id + ":" + flow.revisions.at(-1)?.number} flow={flow} session={session}
          busy={busy} fixture={fixture} showEvidence={setEvidenceId} act={act} refresh={refresh} />}
      </div>
      <aside className="live-panel live-timeline">
        <h2>Cronología</h2>
        {events.length === 0 && <p className="live-muted">Los eventos aparecerán al iniciar la sesión.</p>}
        {session.question && <div className="live-question"><p><strong>{session.question.text}</strong></p>
          {session.question.actionId && <button className="live-link" onClick={() => setEvidenceId(session.question!.actionId!)}>Ver el paso</button>}</div>}
        {canGuide && <form className="live-form" onSubmit={event => {
          event.preventDefault();
          void command(session.question ? { type: "answer", questionId: session.question.id, text: instruction } : { type: "guide", text: instruction });
        }}>
          <label>{session.question ? "Respuesta" : "Orientar al agente"}<input required maxLength={1000} value={instruction}
            onChange={event => setInstruction(event.target.value)} placeholder="Prueba la M" /></label>
          <button className="live-button" disabled={busy || !instruction.trim()}>Enviar</button>
        </form>}
        <ol className="live-events">{events.slice().reverse().map(event => {
          const target = event.type === "action.observed" ? event.payload.actionId
            : event.type === "network.observed" ? event.payload.networkId
            : event.type === "observation.saved" ? event.payload.observationId : undefined;
          return <li key={event.seq}>
            <time dateTime={event.timestamp}>{new Date(event.timestamp).toLocaleTimeString()}</time>
            {target ? <button className="live-link" onClick={() => setEvidenceId(target)}>{eventLabel(event)}</button> : <span>{eventLabel(event)}</span>}
          </li>;
        })}</ol>
      </aside>
    </div>
  </section>;
}

function ObservationDetails({ observation }: { observation: Observation }) {
  return <div className="live-observation">
    <p><strong>{observation.title}</strong></p><p><code>{observation.url}</code></p>
    {observation.results.length > 0 && <p>{observation.results.join(" · ")}</p>}
    {observation.regions.length > 0 && <p className="live-muted">Regiones · {observation.regions.join(" · ")}</p>}
    <ul className="live-chips">{observation.controls.map(control => <li key={control.id}>{control.name} <small>{control.role}</small></li>)}</ul>
  </div>;
}

type ReviewProps = {
  flow: Flow; session: LiveSession; busy: boolean; fixture: boolean; showEvidence: (id: string) => void;
  refresh: (session: LiveSession) => void; act: (work: () => Promise<unknown>) => Promise<void>;
};
function FlowReview({ flow, session, busy, fixture, showEvidence, refresh, act }: ReviewProps) {
  const revision = flow.revisions.at(-1)!;
  const [title, setTitle] = useState(flow.title);
  const [note, setNote] = useState(revision.note);
  const [selected, setSelected] = useState(flow.selected);
  const [approved, setApproved] = useState(flow.state === "approved");
  const [group, setGroup] = useState(flow.group ?? flow.product ?? "");
  const [contrast, setContrast] = useState("");
  const [stockL, setStockL] = useState(false);
  const path = "/flows/" + flow.id;
  const pending = flow.replays.some(item => ["pending", "running"].includes(item.status));
  return <section className="live-panel live-flow">
    <h2>{flow.title}</h2>
    <p>{reviewNames[flow.state]} · {flow.origin === "video" ? "Origen: vídeo" : "Origen: Chromium"} · Revisión {revision.number}</p>
    {flow.recording && <p>{flow.recording}{flow.timestamp && ` · ${flow.timestamp}`}</p>}
    {flow.importedGherkin && <details><summary>Gherkin de origen</summary><pre>{flow.importedGherkin}</pre></details>}
    <ol className="live-steps">{revision.steps.map((step, index) => <li key={index}>
      <b>{step.keyword}</b> {step.text}
      <div className="live-actions">{step.evidence.map((id, i) => <button key={id} className="live-link" onClick={() => showEvidence(id)}>Evidencia {i + 1}</button>)}</div>
    </li>)}</ol>
    {flow.state === "draft" && <form className="live-form" onSubmit={event => {
      event.preventDefault();
      void act(async () => refresh(await request(path + "/contrast", "POST", { flowId: contrast })));
    }}>
      <label>Contrastar con un flujo observado<select value={contrast} required onChange={event => setContrast(event.target.value)}>
        <option value="">Selecciona un flujo</option>{session.flows.filter(item => item.origin === "observed").map(item =>
          <option key={item.id} value={item.id}>{item.title}</option>)}
      </select></label>
      <button className="live-button" disabled={busy || !contrast}>Vincular pasos observados</button>
    </form>}
    <details>
      <summary>Revisar escenario</summary>
      <form className="live-form" onSubmit={event => {
        event.preventDefault();
        void act(async () => refresh(await request(path, "PATCH", { title, note, selected, approved, group })));
      }}>
        <label>Nombre del escenario<input value={title} required maxLength={160} onChange={event => setTitle(event.target.value)} /></label>
        <label>Nota de interpretación<textarea value={note} maxLength={1000} onChange={event => setNote(event.target.value)} /></label>
        <label>Agrupación<input value={group} maxLength={100} onChange={event => setGroup(event.target.value)} /></label>
        <label className="live-check"><input type="checkbox" disabled={flow.state === "draft"} checked={selected} onChange={event => setSelected(event.target.checked)} /> Incluir en exportación</label>
        <label className="live-check"><input type="checkbox" disabled={flow.state === "draft"} checked={approved} onChange={event => setApproved(event.target.checked)} /> Aprobar por QA</label>
        <button className="live-button" disabled={busy}>Guardar revisión</button>
      </form>
    </details>
    <h3>Replay</h3>
    {fixture && flow.state !== "draft" && <label className="live-check"><input type="checkbox" checked={stockL}
      onChange={event => setStockL(event.target.checked)} /> Simular stock en talla L</label>}
    <button className="live-primary" disabled={busy || pending} onClick={() => void act(async () => {
      await request(path + "/replays", "POST", { revision: revision.number, stockL });
      refresh(await request("/sessions/" + session.id));
    })}><Play size={15} /> Reproducir revisión {revision.number}</button>
    <ul className="live-list">{flow.replays.slice().reverse().map(replay => <li key={replay.id}>
      <details><summary>Revisión {replay.revision} · {replayNames[replay.status]} · {new Date(replay.at).toLocaleTimeString()}</summary>
        {replay.fixture?.stockL && <p>Fixture con stock en talla L.</p>}
        <ol className="live-steps">{replay.results.map(result => <li key={result.step}>
          <p>Esperado · {result.expected}</p><p>Observado · {result.actual}</p>
        </li>)}</ol>
      </details>
    </li>)}</ul>
  </section>;
}

function eventLabel(event: LiveEvent): string {
  switch (event.type) {
    case "control.changed": return event.payload.reason ?? (event.payload.private ? "Captura suspendida para acceso privado" :
      event.payload.owner === "agent" ? "Control del agente" : event.payload.owner === "human" ? "Control humano confirmado" : "Control liberado");
    case "session.started": return "Sesión iniciada";
    case "session.finished":
    case "session.interrupted": return event.payload.reason;
    case "question.opened": return event.payload.text;
    case "action.observed": return `${event.payload.actor === "human" ? "Humano" : "Agente"} · ${event.payload.label}`;
    case "action.started": return `En curso · ${event.payload.label}`;
    case "replay.queued": return "Replay en cola";
    case "replay.started": return "Replay iniciado";
    case "replay.finished": return `Replay · ${replayNames[event.payload.label as keyof typeof replayNames] ?? event.payload.label}`;
    default: return event.payload.label;
  }
}
