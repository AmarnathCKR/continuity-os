import { bff } from "../../../server/runtime.ts";

export const dynamic = "force-dynamic";

export const POST = (request: Request) => bff().invitation(request);
