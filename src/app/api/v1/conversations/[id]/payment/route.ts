import { tenantRoute } from "@/server/http/api";
import { confirmCheckoutPayment } from "@/server/services/checkout";

/** Una persona confirma que recibió el pago base del proceso de compra en curso. */
export const POST = tenantRoute(async ({ ctx, params }) => confirmCheckoutPayment(ctx, params.id));
