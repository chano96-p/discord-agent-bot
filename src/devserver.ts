import { execFile, spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";

// !e2e용 dev 서버: 봇이 프로세스 그룹으로 띄우고, 어떻게 끝나든 그룹째 내린다.
// 테스트가 .env에 기대지 않도록 config를 import하지 않는다.

const exec = promisify(execFile);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const LOG_LINES = 200;
const STOP_GRACE_MS = 5000;

export class DevServerError extends Error {
  constructor(
    public reason: "port-busy" | "exited" | "timeout" | "aborted",
    public log: string,
  ) {
    super(`dev 서버 기동 실패 (${reason})`);
  }
}

export type DevServer = { stop(): Promise<void>; logTail(lines?: number): string };

type PidRecord = { pgid: number; startedAt: string };

export async function isResponding(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(2000), redirect: "manual" });
    return true;
  } catch {
    return false;
  }
}

const live = new Set<DevServer>();

export async function startDevServer(opts: {
  cwd: string;
  command: string;
  url: string;
  readyTimeoutMs: number;
  signal: AbortSignal;
  pidFile: string;
}): Promise<DevServer> {
  const { cwd, command, url, readyTimeoutMs, signal, pidFile } = opts;
  // 이미 응답하는 서버는 worktree가 아닌 다른 코드일 수 있으므로 시험하지 않는다
  if (await isResponding(url)) throw new DevServerError("port-busy", "");

  const child = spawn(command, { cwd, shell: true, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  // cwd가 없는 등 실행 자체가 실패하면 pid가 없고 다음 tick에 error가 온다. 받지 않으면 봇 프로세스가 죽는다
  if (child.pid === undefined) {
    const err = await new Promise<Error>((r) => child.once("error", r));
    throw new DevServerError("exited", err.message);
  }
  child.on("error", () => {});
  const pgid = child.pid;

  const lines: string[] = [];
  const partial = { out: "", err: "" };
  // 출력은 줄 단위로 오지 않으므로 스트림별로 마지막 미완성 줄을 들고 있다가 이어 붙인다
  const collect = (key: keyof typeof partial) => (chunk: Buffer) => {
    const parts = (partial[key] + chunk.toString("utf8")).split("\n");
    partial[key] = parts.pop() ?? "";
    lines.push(...parts);
    if (lines.length > LOG_LINES) lines.splice(0, lines.length - LOG_LINES);
  };
  child.stdout.on("data", collect("out"));
  child.stderr.on("data", collect("err"));
  let exited = false;
  child.on("exit", () => (exited = true));

  let stopping: Promise<void> | undefined;
  const server: DevServer = {
    stop: () => (stopping ??= stopGroup()),
    logTail: (n = 30) => [...lines, partial.out, partial.err].filter(Boolean).slice(-n).join("\n").trim(),
  };
  async function stopGroup() {
    live.delete(server);
    await killGroup(pgid);
    await updatePids(pidFile, (rs) => rs.filter((r) => r.pgid !== pgid));
  }
  live.add(server);

  try {
    // 봇이 강제 종료돼도 다음 기동 때 정리할 수 있게, PID 재사용을 구분할 시작 시각과 함께 남긴다
    const startedAt = await processStart(pgid);
    if (startedAt) await updatePids(pidFile, (rs) => [...rs, { pgid, startedAt }]);
  } catch (err) {
    await server.stop().catch(() => {});
    throw err;
  }

  const deadline = Date.now() + readyTimeoutMs;
  let failure: DevServerError["reason"] | undefined;
  while (!failure) {
    if (signal.aborted) failure = "aborted";
    // 응답 확인(최대 2초) 중에 abort됐을 수 있으므로 성공으로 돌려주기 전에 다시 본다
    else if (await isResponding(url)) {
      if (!signal.aborted) return server;
      failure = "aborted";
    } else if (exited) failure = "exited";
    else if (Date.now() > deadline) failure = "timeout";
    else await sleep(500);
  }
  await server.stop();
  throw new DevServerError(failure, server.logTail());
}

export async function stopAll(): Promise<void> {
  await Promise.all([...live].map((s) => s.stop()));
}

export async function cleanupStale(pidFile: string): Promise<number> {
  let killed = 0;
  for (const r of await readPids(pidFile)) {
    // PID가 다른 프로세스에 재사용됐을 수 있으므로 시작 시각이 같을 때만 우리 서버로 본다
    if ((await processStart(r.pgid)) !== r.startedAt) continue;
    await killGroup(r.pgid);
    killed++;
  }
  await updatePids(pidFile, () => []);
  return killed;
}

const locks = new Map<string, Promise<unknown>>();

// 포트가 같으면 레포가 달라도 서로의 서버를 시험하게 되므로 origin 단위로 하나씩 돌린다
export async function withOriginLock<T>(url: string, fn: () => Promise<T>): Promise<T> {
  const key = new URL(url).origin;
  const run = (locks.get(key) ?? Promise.resolve()).then(fn);
  const tail = run.catch(() => {});
  locks.set(key, tail);
  try {
    return await run;
  } finally {
    if (locks.get(key) === tail) locks.delete(key);
  }
}

export function originBusy(url: string): boolean {
  return locks.has(new URL(url).origin);
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

// 확인과 kill 사이에 그룹이 사라질 수 있으므로(ESRCH) kill 실패는 이미 내려간 것으로 본다
function signalGroup(pgid: number, sig: NodeJS.Signals) {
  try {
    process.kill(-pgid, sig);
  } catch {}
}

async function killGroup(pgid: number) {
  if (!groupAlive(pgid)) return;
  signalGroup(pgid, "SIGTERM");
  for (let waited = 0; waited < STOP_GRACE_MS && groupAlive(pgid); waited += 100) await sleep(100);
  if (groupAlive(pgid)) signalGroup(pgid, "SIGKILL");
}

async function processStart(pid: number): Promise<string | undefined> {
  try {
    const { stdout } = await exec("ps", ["-o", "lstart=", "-p", String(pid)]);
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function readPids(file: string): Promise<PidRecord[]> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as PidRecord[];
  } catch {
    return [];
  }
}

// 서버 여러 개가 동시에 기록을 고쳐도 덮어쓰지 않게 차례로 처리한다
let pidQueue: Promise<unknown> = Promise.resolve();
function updatePids(file: string, change: (rs: PidRecord[]) => PidRecord[]): Promise<void> {
  const next = pidQueue.then(async () => writeFile(file, JSON.stringify(change(await readPids(file)))));
  pidQueue = next.catch(() => {});
  return next;
}
