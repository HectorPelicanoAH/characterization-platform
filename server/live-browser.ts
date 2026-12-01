import { createHash, randomUUID } from "node:crypto";
import { chromium, type Browser, type Page, type Request } from "playwright";
import { demoOrigin, type LiveControl, type LiveInput, type NetworkEvidence, type Observation } from "../shared/live-session.ts";
import { normalizedUrl } from "./service-map.ts";
import { serveLiveFixture } from "./live-fixture.ts";
import { clean } from "./process.ts";
import { captureInteractions, inspectPage } from "./live-dom.ts";

type Capture = { name: string; role: string; at: number };
type BrowserOptions = {
  headless?: boolean; stockL?: boolean;
  manual?: (capture: Capture) => void; navigation?: () => void; disconnected?: () => void;
};
const roles = ["link", "button", "textbox", "checkbox", "radio", "combobox", "tab"] as const;
const safeName = (value: string) => clean(value.replace(/[\x00-\x1f\x7f]+/g, " ").trim()).slice(0, 120);
const fixtureRoute = (path: string) => path.replace("/CAM-01", "/{sku}");
const hash = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 24);

export class LiveBrowser {
  private readonly origin: string;
  private network: { at: number; evidence: NetworkEvidence }[] = [];
  private generation = 0;
  manual = false;
  private privateAccess = false;
  private recording = true;

  private constructor(private readonly browser: Browser, readonly page: Page, input: LiveInput) {
    this.origin = new URL(input.url).origin;
  }

  static async open(input: LiveInput, options: BrowserOptions = {}) {
    const headless = options.headless ?? process.env.CHARACTERIZE_LIVE_HEADLESS === "1";
    const browser = await chromium.launch({
      headless,
      executablePath: process.env.CHARACTERIZE_CHROMIUM_PATH,
      env: process.env.DISPLAY || !process.env.CHARACTERIZE_DISPLAY
        ? process.env : { ...process.env, DISPLAY: process.env.CHARACTERIZE_DISPLAY },
    }).catch(error => {
      if (error instanceof Error && error.message.includes("Executable doesn't exist")) {
        throw new Error("Chromium no está instalado. Ejecuta npm run setup:browser.", { cause: error });
      }
      throw new Error(headless ? "No se pudo iniciar Chromium."
        : "No se pudo abrir Chromium en modo visible. Comprueba que el servicio tenga acceso a una sesión gráfica.", { cause: error });
    });
    try {
      const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false, locale: "es-ES" });
      const origin = new URL(input.url).origin;
      const cart = { count: 0 };
      let worker: LiveBrowser;
      await context.route("**/*", async route => {
        const request = route.request();
        const url = new URL(request.url());
        if (origin === demoOrigin) {
          return url.origin === origin
            ? serveLiveFixture(route, options.stockL ?? false, input.allowCart, cart)
            : route.abort();
        }
        if (request.isNavigationRequest() && url.origin !== origin && !worker?.privateAccess) return route.abort();
        return route.continue();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(4000);
      page.setDefaultNavigationTimeout(10000);
      worker = new LiveBrowser(browser, page, input);
      const admitted = new WeakMap<Request, { generation: number; at: number }>();
      page.on("request", request => {
        if (worker.recording) admitted.set(request, { generation: worker.generation, at: Date.now() });
      });
      page.on("response", response => {
        const request = response.request();
        const start = admitted.get(request);
        if (!worker.recording || start?.generation !== worker.generation) return;
        const url = new URL(response.url());
        if (url.origin !== origin || !["xhr", "fetch"].includes(request.resourceType()) ||
            /(?:^|\/)(?:analytics|collect|telemetry|tracking)(?:\/|$)/i.test(url.pathname)) return;
        const route = origin === demoOrigin ? fixtureRoute(url.pathname) : normalizedUrl(url.href)?.pathname;
        if (!route) return;
        worker.network.push({ at: start.at, evidence: {
          id: randomUUID(), method: request.method(), route, status: response.status(),
          startedAt: new Date(start.at).toISOString(), at: new Date().toISOString(),
        } });
        if (worker.network.length > 100) worker.network.shift();
      });
      if (options.manual) {
        await page.exposeBinding("characterizeInteraction", ({ frame }, capture: unknown) => {
          if (frame !== page.mainFrame() || !worker.manual || !worker.recording ||
              new URL(frame.url()).origin !== origin || !capture || typeof capture !== "object") return;
          const { name, role, at } = capture as Capture;
          if (typeof name !== "string" || typeof role !== "string" || !Number.isFinite(at)) return;
          const label = safeName(name);
          if (label) options.manual?.({ name: label, role: safeName(role), at: Date.now() });
        });
        await page.addInitScript(captureInteractions);
        page.on("domcontentloaded", () => void worker.syncCapture().catch(() => {}));
        page.on("framenavigated", frame => {
          if (frame === page.mainFrame() && worker.manual && worker.recording && worker.inScope()) options.navigation?.();
        });
      }
      await page.goto(input.url, { waitUntil: "domcontentloaded" });
      browser.on("disconnected", () => options.disconnected?.());
      page.on("close", () => options.disconnected?.());
      return worker;
    } catch (error) {
      await browser.close().catch(() => {});
      throw error;
    }
  }

  async setCapture(recording: boolean, manual: boolean, privateAccess = false) {
    this.generation++;
    this.network = [];
    this.recording = recording;
    this.manual = manual;
    this.privateAccess = privateAccess;
    await this.syncCapture().catch(() => {});
  }

  inScope() {
    return new URL(this.page.url()).origin === this.origin;
  }

  private syncCapture() {
    const enabled = this.manual && this.recording;
    return this.page.evaluate(enabled => {
      (window as unknown as { characterizeManual: boolean }).characterizeManual = enabled;
    }, enabled);
  }

  async observe(): Promise<Observation> {
    if (!this.recording) throw new Error("La captura privada está suspendida.");
    const url = new URL(this.page.url());
    if (url.origin !== this.origin) throw new Error("La página actual está fuera del alcance.");
    const fixture = this.origin === demoOrigin;
    const dom = await this.page.evaluate<{
      title: string; controls: { role: string; name: string }[]; regions: string[]; results: string[];
    }>(`${inspectPage}(${fixture})`);
    const route = fixture ? fixtureRoute(url.pathname) : normalizedUrl(url.href)?.pathname ?? "/";
    const controls: LiveControl[] = dom.controls.filter(item => item.name).map(({ role, name }, index) => ({
      id: String(index + 1), role: safeName(role), name: safeName(name),
    }));
    const title = safeName(dom.title);
    const names = controls.filter(control => !fixture || !["Avísame", "Añadir al carrito"].includes(control.name));
    const screen = hash(JSON.stringify([url.origin, route, fixture ? route : names.map(({ role, name }) => [role, name]).sort()]));
    return { id: randomUUID(), screen, url: url.origin + route, title, controls,
      regions: dom.regions.map(name => safeName(name ?? "")), results: dom.results.map(safeName), at: new Date().toISOString() };
  }

  async settled(): Promise<Observation> {
    await this.page.waitForLoadState("domcontentloaded").catch(() => {});
    await this.page.waitForTimeout(120);
    if (this.origin === demoOrigin)
      await this.page.getByText("Consultando disponibilidad", { exact: true }).waitFor({ state: "hidden", timeout: 3500 }).catch(() => {});
    return this.observe();
  }

  takeNetwork(since: number, actionId: string): NetworkEvidence[] {
    const evidence = this.network.map(({ at, evidence }) => at >= since
      ? { ...evidence, actionId, correlation: "candidate" as const }
      : evidence);
    this.network = [];
    return evidence;
  }

  async press(control: LiveControl) {
    const role = roles.find(role => role === control.role);
    if (!role || this.origin !== demoOrigin) throw new Error("Control fuera del alcance automático.");
    const allowed = ["Ver CAM-01", "Catálogo", "Talla M", "Talla L", "Añadir al carrito", "Vaciar carrito"];
    if (!allowed.includes(control.name)) throw new Error("Operación fuera del alcance automático.");
    await this.page.getByRole(role, { name: control.name, exact: true }).click();
  }

  async close() {
    await this.setCapture(false, false);
    await this.browser.close();
  }
}
