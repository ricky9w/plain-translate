import type { InferEnv, UnwrapConfig } from "cf/config";
import type { worker } from "../cloudflare.config.js";

export type WorkerEnv = InferEnv<UnwrapConfig<typeof worker>> & {
  ADMIN_PASSPHRASE?: string;
};
