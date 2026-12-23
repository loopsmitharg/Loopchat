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
  upsell: { label: "Entrega exprés", amount: 4975, messages: ["Sumás la entrega exprés por $4.975?"] },
};

test("una persona confirma el pago desde la conversación y el bot ofrece el adicional", async ({ page }) => {
  const pool = new Pool({ connectionString: DB, max: 1 });
  // compra en curso sobre una conversación DEMO atendida por el bot (el camino por chat está en tests/integration/checkout.test.ts)
  const { rows } = await pool.query(`
    select c.id, b.id as bot_id, b.published_version_id as version_id
    from conversations c join contacts k on k.id = c.contact_id
      join bots b on b.tenant_id = c.tenant_id and b.published_version_id is not null and b.status = 'active'
      join memberships m on m.tenant_id = c.tenant_id join "user" u on u.id = m.user_id and u.email = $1
    where c.attention_mode = 'bot' and (c.active_bot_id is null or c.active_bot_id = b.id) order by c.id limit 1`, [USERS.adminA]);
  const { id, bot_id, version_id } = rows[0];
  await pool.query(`update bot_versions set settings = jsonb_set(settings, '{config,checkout}', $2::jsonb) where id = $1`, [version_id, JSON.stringify({ flows: [flow] })]);
  const state = { flow: flow.key, step: "awaiting_payment", label: flow.label, amount: flow.amount, offered: [], paid: [], claimed: true, botId: bot_id, versionId: version_id, last: null };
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
    await noHorizontalOverflow(page);
    if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/checkout-${width}.png` });
  }
  page.once("dialog", (d) => d.accept());
  await button.click();
  await expect(section).toContainText("Pago confirmado · adicional ofrecido");
  await expect(button).toHaveCount(0);
  await expect(page.getByText("Sumás la entrega exprés por $4.975?").first()).toBeVisible({ timeout: 20_000 });
});
