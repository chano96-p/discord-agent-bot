import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { cleanupStale, DevServerError, isResponding, originBusy, startDevServer, stopAll, withOriginLock } from "./devserver.js";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "devserver-test-"));

async function freePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, r));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise((r) => srv.close(r));
  return port;
}

// delayMs 뒤에 port에서 listen하는 http 서버 명령
const serverCmd = (port: number, delayMs = 0) =>
  `node -e "setTimeout(() => require('http').createServer((q, s) => s.end('ok')).listen(${port}), ${delayMs})"`;

const alive = (pgid: number) => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
};

// pgrep은 일치하는 프로세스가 없으면 1로 끝난다
const processRunning = (pattern: string) => {
  try {
    return execFileSync("pgrep", ["-f", pattern], { encoding: "utf8" }).trim() !== "";
  } catch {
    return false;
  }
};

const readPids = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Array<{ pgid: number }>;

async function expectReason(p: Promise<unknown>, reason: DevServerError["reason"]): Promise<DevServerError> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof DevServerError, String(err));
    assert.equal(err.reason, reason);
    return err;
  }
  assert.fail(`${reason}로 실패해야 함`);
}

test("isResponding: 떠 있는 포트는 true, 닫힌 포트는 false", async () => {
  const port = await freePort();
  assert.equal(await isResponding(`http://localhost:${port}`), false);
  const p = spawn("sh", ["-c", serverCmd(port)], { detached: true, stdio: "ignore" });
  try {
    for (let i = 0; i < 40 && !(await isResponding(`http://localhost:${port}`)); i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(await isResponding(`http://localhost:${port}`), true);
  } finally {
    process.kill(-p.pid!, "SIGKILL");
  }
});

test("startDevServer: 포트가 이미 응답하면 기동하지 않고 port-busy", async () => {
  const port = await freePort();
  const other = spawn("sh", ["-c", serverCmd(port)], { detached: true, stdio: "ignore" });
  const dir = tmp();
  try {
    for (let i = 0; i < 40 && !(await isResponding(`http://localhost:${port}`)); i++) await new Promise((r) => setTimeout(r, 100));
    await expectReason(
      startDevServer({
        cwd: dir,
        command: "touch started",
        url: `http://localhost:${port}`,
        readyTimeoutMs: 5000,
        signal: new AbortController().signal,
        pidFile: path.join(dir, "pids.json"),
      }),
      "port-busy",
    );
    assert.equal(existsSync(path.join(dir, "started")), false);
  } finally {
    process.kill(-other.pid!, "SIGKILL");
  }
});

test("startDevServer: 응답할 때까지 기다리고, stop하면 내려가며 PID 기록도 지운다", async () => {
  const port = await freePort();
  const dir = tmp();
  const pidFile = path.join(dir, "pids.json");
  const url = `http://localhost:${port}`;
  const server = await startDevServer({
    cwd: dir,
    command: serverCmd(port, 1000),
    url,
    readyTimeoutMs: 10_000,
    signal: new AbortController().signal,
    pidFile,
  });
  assert.equal(await isResponding(url), true);
  assert.equal(readPids(pidFile).length, 1);
  const { pgid } = readPids(pidFile)[0];
  await server.stop();
  await server.stop();
  assert.equal(await isResponding(url), false);
  assert.equal(alive(pgid), false);
  assert.deepEqual(readPids(pidFile), []);
});

test("startDevServer: 명령이 먼저 죽으면 제한 시간을 기다리지 않고 exited", async () => {
  const dir = tmp();
  const started = Date.now();
  const err = await expectReason(
    startDevServer({
      cwd: dir,
      command: "echo boom; exit 1",
      url: `http://localhost:${await freePort()}`,
      readyTimeoutMs: 5000,
      signal: new AbortController().signal,
      pidFile: path.join(dir, "pids.json"),
    }),
    "exited",
  );
  assert.ok(Date.now() - started < 5000);
  assert.match(err.log, /boom/);
});

test("startDevServer: 제한 시간이 지나면 timeout, 프로세스 그룹은 내려간다", async () => {
  const dir = tmp();
  const pidFile = path.join(dir, "pids.json");
  await expectReason(
    startDevServer({
      cwd: dir,
      command: "sleep 30",
      url: `http://localhost:${await freePort()}`,
      readyTimeoutMs: 1000,
      signal: new AbortController().signal,
      pidFile,
    }),
    "timeout",
  );
  assert.equal(processRunning("^sleep 30$"), false);
});

test("startDevServer: 기동 대기 중 abort되면 aborted, 프로세스 그룹은 내려간다", async () => {
  const dir = tmp();
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), 300);
  await expectReason(
    startDevServer({
      cwd: dir,
      command: "sleep 31",
      url: `http://localhost:${await freePort()}`,
      readyTimeoutMs: 10_000,
      signal: ctrl.signal,
      pidFile: path.join(dir, "pids.json"),
    }),
    "aborted",
  );
  assert.equal(processRunning("^sleep 31$"), false);
});

test("cleanupStale: 기록한 시작 시각이 같은 그룹만 죽인다", async () => {
  const dir = tmp();
  const pidFile = path.join(dir, "pids.json");
  const ours = spawn("sleep", ["32"], { detached: true, stdio: "ignore" });
  const reused = spawn("sleep", ["33"], { detached: true, stdio: "ignore" });
  const lstart = (pid: number) => execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" }).trim();
  try {
    writeFileSync(
      pidFile,
      JSON.stringify([
        { pgid: ours.pid, startedAt: lstart(ours.pid!) },
        { pgid: reused.pid, startedAt: "Thu Jan  1 00:00:00 1970" },
        { pgid: 999_999, startedAt: "Thu Jan  1 00:00:00 1970" },
      ]),
    );
    assert.equal(await cleanupStale(pidFile), 1);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(alive(ours.pid!), false);
    assert.equal(alive(reused.pid!), true);
    assert.deepEqual(readPids(pidFile), []);
  } finally {
    if (alive(reused.pid!)) process.kill(-reused.pid!, "SIGKILL");
    if (alive(ours.pid!)) process.kill(-ours.pid!, "SIGKILL");
  }
});

test("withOriginLock: 같은 origin은 차례로, 다른 origin은 동시에, 앞이 실패해도 뒤는 실행", async () => {
  const log: string[] = [];
  const job = (name: string, ms: number, fail = false) => async () => {
    log.push(`${name}:start`);
    await new Promise((r) => setTimeout(r, ms));
    log.push(`${name}:end`);
    if (fail) throw new Error(name);
  };
  assert.equal(originBusy("http://localhost:3000"), false);
  const all = Promise.allSettled([
    withOriginLock("http://localhost:3000/a", job("a", 100, true)),
    withOriginLock("http://localhost:3000/b", job("b", 10)),
    withOriginLock("http://localhost:4000", job("c", 10)),
  ]);
  assert.equal(originBusy("http://localhost:3000/x"), true);
  await all;
  assert.equal(originBusy("http://localhost:3000"), false);
  assert.ok(log.indexOf("a:end") < log.indexOf("b:start"), log.join(","));
  assert.ok(log.indexOf("c:start") < log.indexOf("a:end"), log.join(","));
  assert.ok(log.includes("b:end"));
});

test("startDevServer: 실행 자체가 실패해도(cwd 없음) 프로세스가 죽지 않고 exited", async () => {
  const dir = tmp();
  await expectReason(
    startDevServer({
      cwd: path.join(dir, "no-such-dir"),
      command: "echo hi",
      url: `http://localhost:${await freePort()}`,
      readyTimeoutMs: 5000,
      signal: new AbortController().signal,
      pidFile: path.join(dir, "pids.json"),
    }),
    "exited",
  );
});

test("stopAll: 이 프로세스가 띄운 서버를 모두 내린다", async () => {
  const dir = tmp();
  const ports = [await freePort(), await freePort()];
  for (const port of ports) {
    await startDevServer({
      cwd: dir,
      command: serverCmd(port),
      url: `http://localhost:${port}`,
      readyTimeoutMs: 10_000,
      signal: new AbortController().signal,
      pidFile: path.join(dir, "pids.json"),
    });
  }
  await stopAll();
  for (const port of ports) assert.equal(await isResponding(`http://localhost:${port}`), false);
  assert.deepEqual(readPids(path.join(dir, "pids.json")), []);
});
