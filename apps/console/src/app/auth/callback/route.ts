import { bff } from "../../../server/runtime.ts";

export const dynamic = "force-dynamic";

export const GET = (request: Request) => bff().callback(request);
