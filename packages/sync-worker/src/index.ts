import { createSyncApp } from "./app.js";
import type { WorkerEnv } from "./env.js";

const app = createSyncApp();

export default {
  fetch: (request: Request, env: WorkerEnv, ctx: ExecutionContext) => app.fetch(request, env, ctx),
} satisfies ExportedHandler<WorkerEnv>;
