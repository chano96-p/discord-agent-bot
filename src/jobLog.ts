import { mkdirSync } from "node:fs";
import path from "node:path";
import { config } from "./config.js";
import { JobLog } from "./jobs.js";

mkdirSync(config.root, { recursive: true });

export const jobLog = new JobLog(path.join(config.root, "jobs.jsonl"));
