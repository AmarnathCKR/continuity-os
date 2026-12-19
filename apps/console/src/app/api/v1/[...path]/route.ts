import { bff } from "../../../../server/runtime.ts";

export const dynamic = "force-dynamic";

/** Only the operations in server/api-proxy.ts are passed on; everything else is 404. */
const proxy = (request: Request) => bff().proxy(request);

export const GET = proxy;
export const POST = proxy;
export const PATCH = proxy;
export const PUT = proxy;
export const DELETE = proxy;
