import { expect, test } from "@playwright/test";
import { Pool } from "pg";
import { login, noHorizontalOverflow, USERS } from "./helpers";

const DB = process.env.E2E_DATABASE_URL ?? "postgres://loopchat:loopchat@localhost:5432/loopchat_e2e";
const flow = {
  key: "kit_demo",
  label: "Kit de prueba",
  amount: 17975,
  startWhen: "quiere avanzar",
  request: ["Enviá el archivo"],
  payment: ["Alias de prueba"],
  paid: ["¡Listo! Ya confirmamos tu pago."],
  paidHandoffNote: "Ofrecer entrega en 48 h",
};

test("una persona confirma el pago desde la conversación y el bot avisa y deriva", async ({ page, request }) => {
  const pool = new Pool({ connectionString: DB, max: 1 });
  // contacto propio: esta prueba deriva la conversación y no debe tocar las que usan otras pruebas
  const phone = "+5491160007001";
  const { accounts } = await (await request.get("http://localhost:3011/__sim/state")).json();
  const account = accounts.find((a: { conversations: { messages: { content: string | null }[] }[] }) => a.conversations.some((c) => c.messages.some((m) => m.content?.includes("taladro"))));
  await request.post("http://localhost:3011/__sim/incoming", { data: { accountId: account.id, phone, name: "Compra (DEMO)", content: "Hola! Cuál es el precio del taladro percutor?" } });
  const answered = `select 1 from messages m join conversations c on c.id = m.conversation_id join contacts k on k.id = c.contact_id where k.phone_e164 = $1 and m.direction = 'out' and m.status = 'sent'`;
  await expect.poll(async () => (await pool.query(answered, [phone])).rowCount, { timeout: 20_000 }).toBeGreaterThan(0);
  // compra en curso sobre una conversación atendida por el bot (el camino por chat está en tests/integration/checkout.test.ts)
  const { rows } = await pool.query(`
    select c.id, b.id as bot_id, b.published_version_id as version_id
    from conversations c join contacts k on k.id = c.contact_id
      join bots b on b.tenant_id = c.tenant_id and b.published_version_id is not null and b.status = 'active'
      join memberships m on m.tenant_id = c.tenant_id join "user" u on u.id = m.user_id and u.email = $1
    where c.attention_mode = 'bot' and (c.active_bot_id is null or c.active_bot_id = b.id) and k.phone_e164 = $2 limit 1`, [USERS.adminA, phone]);
  const { id, bot_id, version_id } = rows[0];
  await pool.query(`update bot_versions set settings = jsonb_set(settings, '{config,checkout}', $2::jsonb) where id = $1`, [version_id, JSON.stringify({ flows: [flow] })]);
  const state = { flow: flow.key, step: "awaiting_payment", label: flow.label, amount: flow.amount, offered: [], paid: [], claimed: true, credit: { from: "Escáner de prueba", to: "Kit de prueba", balance: 11000 }, botId: bot_id, versionId: version_id, last: null };
  await pool.query(`update conversations set checkout = $2::jsonb where id = $1`, [id, JSON.stringify(state)]);
  await pool.end();

  await login(page, USERS.adminA);
  await page.goto(`/conversaciones?c=${id}`);
  const section = page.getByRole("region", { name: "Compra en curso" });
  const button = section.getByRole("button", { name: "Confirmar pago recibido" });
  for (const width of [390, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    if (!(await button.isVisible())) await page.getByRole("button", { name: "Ver ficha del contacto y oportunidades" }).click();
    await expect(button).toBeVisible();
    await expect(section).toContainText("Pago pendiente de validar");
    await expect(section).toContainText("Pasa de Escáner de prueba a Kit de prueba");
    await noHorizontalOverflow(page);
    if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/checkout-${width}.png` });
  }
  page.once("dialog", (d) => d.accept());
  await button.click();
  await expect(section).toContainText("Pago confirmado");
  await expect(button).toHaveCount(0);
  await expect(page.getByText("¡Listo! Ya confirmamos tu pago.").first()).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("button", { name: "Tomar conversación" })).toBeVisible({ timeout: 20_000 }); // derivada: el bot dejó de atender
});

test("guardar la ficha del contacto no borra una etiqueta que sumó el bot mientras estaba abierta", async ({ page }) => {
  const pool = new Pool({ connectionString: DB, max: 1 });
  const { rows } = await pool.query(`select k.id from contacts k join memberships m on m.tenant_id = k.tenant_id join "user" u on u.id = m.user_id and u.email = $1 where k.name like 'Lucía%' limit 1`, [USERS.adminA]);
  await login(page, USERS.adminA);
  await page.goto(`/contactos/${rows[0].id}`);
  await page.getByLabel("Notas").fill("nota nueva");
  await pool.query(`update contacts set tags = array_append(tags, 'CV Analyzer') where id = $1`, [rows[0].id]);
  await page.getByRole("button", { name: "Guardar" }).first().click();
  await expect(page.getByText("Contacto actualizado.")).toBeVisible();
  const after = await pool.query(`select tags, notes from contacts where id = $1`, [rows[0].id]);
  await pool.end();
  expect(after.rows[0].notes).toBe("nota nueva");
  expect(after.rows[0].tags).toContain("CV Analyzer");
});
