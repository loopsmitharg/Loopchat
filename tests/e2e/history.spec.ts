import { expect, test, type APIRequestContext } from "@playwright/test";
import { login, noHorizontalOverflow, USERS } from "./helpers";

const SIM = "http://localhost:3011/__sim";
const PHONE = "+5491160009001";
const texts = Array.from({ length: 65 }, (_, i) => `historial ${String(i + 1).padStart(2, "0")}`);

async function send(request: APIRequestContext, accountId: number, contents: string[]) {
  let id = 0;
  for (const content of contents) id = (await (await request.post(`${SIM}/incoming`, { data: { accountId, phone: PHONE, name: "Historial (DEMO)", content } })).json()).conversationId;
  return id;
}

test("historial: 65 mensajes, avisos internos, chat resuelto y nuevo, recarga y reapertura", async ({ page, request }) => {
  test.setTimeout(120_000);
  type Conv = { id: number; status: string; messages: { content: string }[] };
  const accounts = async () => (await (await request.get(`${SIM}/state`)).json()).accounts as { id: number; conversations: Conv[] }[];
  const acc = (await accounts()).find((a) => a.conversations.some((c) => c.messages.some((m) => m.content?.includes("taladro"))))!;
  // el primero pide una persona: el bot deja de responder y el hilo queda predecible
  const oldCw = await send(request, acc.id, ["quiero hablar con una persona", ...texts.slice(0, 40)]);
  await request.post(`${SIM}/activity`, { data: { accountId: acc.id, conversationId: oldCw, count: 25 } });
  await send(request, acc.id, texts.slice(40));

  await login(page, USERS.adminA);
  await page.goto("/conversaciones");
  const row = page.getByRole("button", { name: /Historial \(DEMO\)/ });
  const thread = page.getByRole("list", { name: "Mensajes", exact: true });
  const more = page.getByRole("button", { name: "Ver mensajes anteriores" });
  const loaded = async (list = thread) => (await list.getByText(/^historial \d\d$/).allInnerTexts());
  const expandAll = async () => {
    for (let i = 0; i < 12 && (await more.count()); i++) {
      await more.click();
      await expect(more.and(page.locator("[aria-busy='true'], [disabled]"))).toHaveCount(0);
      await page.waitForTimeout(150);
    }
    await expect(more).toHaveCount(0);
  };

  await row.click();
  await expect(thread.getByText("historial 65")).toBeVisible({ timeout: 20_000 });
  expect((await loaded()).at(-1)).toBe("historial 65");
  await expandAll();
  expect(await loaded()).toEqual(texts);
  await page.waitForTimeout(5000); // una actualización periódica no pierde ni repite lo cargado
  expect(await loaded()).toEqual(texts);
  await page.reload();
  await expect(thread.getByText("historial 65")).toBeVisible();
  await expandAll();
  expect(await loaded()).toEqual(texts);

  // se resuelve y el cliente vuelve a escribir: conversación nueva, la previa como bloque
  await page.getByRole("button", { name: "Resolver" }).click();
  await expect(page.getByText(/· Resuelta/).first()).toBeVisible();
  await page.waitForTimeout(1000);
  const newCw = await send(request, acc.id, ["quiero hablar con una persona", "volví a escribir"]);
  expect(newCw).not.toBe(oldCw);
  await page.goto("/conversaciones");
  await row.click();
  await expect(thread.getByText("volví a escribir")).toBeVisible({ timeout: 20_000 });
  expect(await loaded()).toEqual([]);
  await expandAll();
  const block = page.getByRole("region", { name: /Conversación previa .* Resuelta/ });
  await expect(block).toHaveCount(1);
  expect(await loaded(block.getByRole("list"))).toEqual(texts);
  expect(await loaded()).toEqual([]); // no se mezclan
  await expect(page.getByText("Conversación actual · Abierta")).toBeVisible();
  for (const width of [390, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.getByText("Conversación actual · Abierta").scrollIntoViewIfNeeded();
    await noHorizontalOverflow(page);
    if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/historial-${width}.png` });
  }
  await block.locator("header").scrollIntoViewIfNeeded();
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/historial-bloque.png` });
  // cambiar de chat y volver
  await page.getByRole("button", { name: /Lucía Fernández/ }).click();
  await expect(thread.getByText("El taladro percutor cuesta $85.000")).toBeVisible();
  await expect(block).toHaveCount(0);
  await row.click();
  await expect(thread.getByText("volví a escribir")).toBeVisible();
  await expandAll();
  expect(await loaded(block.getByRole("list"))).toEqual(texts);
  const convs = (await accounts()).find((a) => a.id === acc.id)!.conversations;
  expect(convs.find((c) => c.id === oldCw)!.status).toBe("resolved"); // mirar no reabre
});
