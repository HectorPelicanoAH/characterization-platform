import type { Route } from "playwright";

const shell = (title: string, content: string) => `<!doctype html>
<html lang="es"><meta charset="utf-8"><title>${title}</title>
<style>
body{font:17px system-ui;background:#f5f4ed;color:#262c24;max-width:760px;margin:55px auto;padding:24px}
main{background:white;border:1px solid #d5dacd;border-radius:12px;padding:24px}
a{color:#315a47}button{font:inherit;padding:9px 16px;margin-right:8px;cursor:pointer}
button[aria-pressed=true]{background:#315a47;color:white} [role=status]{min-height:1.6em}
</style><nav aria-label="Tienda"><a href="/catalog">Catálogo</a></nav>
<main><h1>${title}</h1>${content}</main></html>`;

export async function serveLiveFixture(route: Route, stockL: boolean, allowCart: boolean, cart: { count: number }) {
  const url = new URL(route.request().url());
  const method = route.request().method();
  const json = (value: unknown, status = 200) => route.fulfill({ json: value, status });
  if (method === "GET" && url.pathname === "/api/products/CAM-01/stock") {
    const size = url.searchParams.get("size");
    if (size !== "M" && size !== "L") return json({ error: "Talla desconocida" }, 400);
    return json({ available: size === "M" || stockL });
  }
  if (method === "POST" && url.pathname === "/analytics") return route.fulfill({ status: 204 });
  if (method === "POST" && url.pathname === "/api/cart" && allowCart) return json({ count: ++cart.count });
  if (method === "DELETE" && url.pathname === "/api/cart" && allowCart) {
    cart.count = 0;
    return json({ count: 0 });
  }
  if (method !== "GET") return json({ error: "Operación fuera del alcance" }, 403);
  let html: string;
  if (url.pathname === "/catalog" || url.pathname === "/") {
    html = shell("Catálogo", '<article aria-label="Camiseta"><h2>Camiseta</h2><p>CAM-01 · 19 €</p><a href="/products/CAM-01">Ver CAM-01</a></article>');
  } else if (url.pathname === "/products/CAM-01") {
    html = shell("Camiseta CAM-01", `
      <section aria-label="Tallas"><h2>Tallas</h2>
        <button data-size="M" aria-pressed="false">Talla M</button>
        <button data-size="L" aria-pressed="false">Talla L</button>
        <p role="status" id="availability">Selecciona una talla</p>
        <button id="notify" hidden>Avísame</button>
        ${allowCart ? '<button id="add" hidden>Añadir al carrito</button><button id="empty">Vaciar carrito</button><p role="status" id="cart">Carrito vacío</p>' : ''}
      </section>
      <script>
        let selection = 0;
        const sizes = [...document.querySelectorAll("[data-size]")];
        const notify = document.querySelector("#notify");
        const add = document.querySelector("#add");
        const availability = document.querySelector("#availability");
        for (const button of sizes) button.addEventListener("click", async () => {
          const current = ++selection;
          for (const option of sizes) option.setAttribute("aria-pressed", String(option === button));
          availability.textContent = "Consultando disponibilidad";
          notify.hidden = true;
          if (add) add.hidden = true;
          const size = button.dataset.size;
          void fetch("/analytics", {method:"POST"}).catch(() => {});
          try {
            const response = await fetch("/api/products/CAM-01/stock?size=" + size);
            if (!response.ok) throw new Error();
            const {available} = await response.json();
            if (current !== selection) return;
            availability.textContent = available ? "En stock" : "Agotada";
            notify.hidden = available;
            if (add) add.hidden = !available;
          } catch {
            if (current === selection) availability.textContent = "Disponibilidad no confirmada";
          }
        });
        if (add) {
          const changeCart = async method => {
            const response = await fetch("/api/cart", {method});
            if (!response.ok) return;
            const {count} = await response.json();
            document.querySelector("#cart").textContent = count ? "Unidades en carrito: " + count : "Carrito vacío";
          };
          add.onclick = () => changeCart("POST");
          document.querySelector("#empty").onclick = () => changeCart("DELETE");
        }
      </script>`);
  } else return route.fulfill({ status: 404, body: "Página desconocida" });
  return route.fulfill({ contentType: "text/html; charset=utf-8", body: html });
}
