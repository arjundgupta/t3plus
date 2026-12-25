import { t3Home } from "../app.mjs";

export const home = process.env.T3CODE_HOME || t3Home();
export const cli = "~/.t3plus/inject/queue/t3q";
export const jobPath =
  "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:" +
  process.env.HOME +
  "/.local/bin";
