import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import workflowExtension, { type SessionInput } from "../src/index.js";
import { FairAgentScheduler } from "../src/agent-execution.js";
import { AgentAdmissionController, type AdmissionTelemetry } from "../src/agent-admission.js";
import { loadSettings } from "../src/settings.js";
import { testExtensionApi } from "./support.js";
import { testTransport, type TestPiSession } from "./test-transport.js";

// Several launches: a regression to "whichever replay lookup finishes first" is intermittent.
void test("concurrently issued agent calls start in call order under a concurrency limit", { timeout: 60_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "pi-extensible-workflows-admission-"));
  const cwd = join(home, "project");
  mkdirSync(cwd, { recursive: true });
  const tools: Array<{ name: string; execute: (...args: unknown[]) => Promise<unknown> }> = [];
  const starts: string[] = [];
  let sessionCount = 0;
  const createSession = async (input: SessionInput): Promise<TestPiSession> => {
    const label = input.sessionLabel.split(":")[1] ?? "unknown";
    return {
      sessionId: `${label}-${String(++sessionCount)}`, sessionFile: `/sessions/${label}.jsonl`,
      messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }], getSessionStats: () => ({ tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, cost: 0 }),
      prompt: async () => { starts.push(label); }, abort: async () => {}, steer: async () => {}, dispose() {},
    };
  };
  workflowExtension(testExtensionApi({ registerTool(tool: (typeof tools)[number]) { tools.push(tool); }, on() {}, getThinkingLevel: () => "medium", getActiveTools: () => ["workflow"] }), home, async () => {}, testTransport(createSession));
  const workflow = tools.find(({ name }) => name === "workflow");
  assert.ok(workflow);
  const context = { cwd, hasUI: false, model: { provider: "openai", id: "gpt" }, sessionManager: { getSessionId: () => "session" } };
  const labels = ["first", "second", "third", "fourth"];
  const script = `return await Promise.all([${labels.map((label) => `agent(${JSON.stringify(label)}, { label: ${JSON.stringify(label)} })`).join(", ")}]);`;
  for (let launch = 0; launch < 6; launch += 1) {
    starts.length = 0;
    await workflow.execute(`launch-${String(launch)}`, { name: "admission-order", script, concurrency: 1, foreground: true }, new AbortController().signal, undefined, context);
    assert.deepEqual(starts, labels, `launch ${String(launch)} started agents out of call order`);
  }
});

// --- OPS-20 admission vectors (agent-admission-control.md): baseline tuple unless overridden. ---
function baselineTelemetry(over: Partial<AdmissionTelemetry> = {}): AdmissionTelemetry {
  return {
    memAvailableGiB: 16.83, psiMemSomeAvg10: 0, psiMemSomeAvg60: 0, psiMemSomeAvg300: 0,
    psiMemFullAvg10: 0, psiMemFullAvg300: 0, psiIoSomeAvg10: 0, psiIoFullAvg300: 0,
    swapRateMiBPer30s: 0, thinDataPct: 0, thinMetaPct: 0, telemetryAgeS: 5, ...over,
  };
}
function enforceController(): AgentAdmissionController { return new AgentAdmissionController({ mode: "enforce", retryDelayMs: 5 }); }
function prime(controller: AgentAdmissionController, telemetry: AdmissionTelemetry, atS = 0): void {
  controller.observe(telemetry, atS);
  controller.observe(telemetry, atS + 30);
}
const tick = (ms = 20): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

void test("OPS-20 deterministic vectors 1-27", async () => {
  const base = baselineTelemetry();
  // 1 happy path
  {
    const c = enforceController();
    const v = c.evaluate({ agentId: "v1", telemetry: base, nowS: 100, activeAgents: 0, reservedGiB: 0, queuedRequests: 0, waitS: 0 });
    assert.equal(v.decision, "admit"); assert.equal(v.reason, "admitted"); assert.equal(v.reservation?.estGiB, 1);
  }
  // 2 throttle admits single slot
  {
    const c = enforceController(); const t = baselineTelemetry({ memAvailableGiB: 7.9 }); prime(c, t);
    const v = c.evaluate({ agentId: "v2", telemetry: t, nowS: 30, activeAgents: 0, reservedGiB: 0 });
    assert.equal(v.decision, "admit"); assert.equal(v.state, "throttle"); assert.equal(v.reason, "throttle-single");
  }
  // 3 throttle is one-at-a-time
  {
    const c = enforceController(); const t = baselineTelemetry({ memAvailableGiB: 7.9 }); prime(c, t);
    const v = c.evaluate({ agentId: "v3", telemetry: t, nowS: 30, activeAgents: 1, reservedGiB: 1 });
    assert.equal(v.decision, "defer"); assert.equal(v.reason, "throttle-single");
  }
  // 4 critical immediate, first sample
  {
    const c = enforceController();
    const v = c.evaluate({ agentId: "v4", telemetry: baselineTelemetry({ memAvailableGiB: 3.9 }), nowS: 100 });
    assert.equal(v.decision, "reject"); assert.equal(v.reason, "critical-pressure"); assert.equal(v.state, "stop");
  }
  // 5 boundary mem == 4 is not Stop
  {
    const c = enforceController(); const t = baselineTelemetry({ memAvailableGiB: 4.0 }); prime(c, t);
    const v = c.evaluate({ agentId: "v5", telemetry: t, nowS: 30, activeAgents: 0, reservedGiB: 0 });
    assert.equal(v.decision, "admit"); assert.equal(v.state, "throttle");
  }
  // 6 exit threshold above enter: 9.0 held 60s stays throttle
  {
    const c = enforceController(); prime(c, baselineTelemetry({ memAvailableGiB: 7.9 }));
    c.observe(baselineTelemetry({ memAvailableGiB: 9.0 }), 30);
    const v = c.evaluate({ agentId: "v6", telemetry: baselineTelemetry({ memAvailableGiB: 9.0 }), nowS: 90, activeAgents: 1, reservedGiB: 1 });
    assert.equal(v.decision, "defer"); assert.equal(v.state, "throttle");
  }
  // 7 exit boundary >= 10 re-enters Normal
  {
    const c = enforceController(); prime(c, baselineTelemetry({ memAvailableGiB: 7.9 }));
    c.observe(baselineTelemetry({ memAvailableGiB: 10.0 }), 30);
    const v = c.evaluate({ agentId: "v7", telemetry: baselineTelemetry({ memAvailableGiB: 10.0 }), nowS: 90, activeAgents: 5, reservedGiB: 5, activeByClass: { SMALL: 2, MEDIUM: 2, LARGE: 1 } });
    assert.equal(v.decision, "admit"); assert.equal(v.state, "normal");
  }
  // 8 enter hold not yet met (10s < 30s)
  {
    const c = enforceController(); const t = baselineTelemetry({ memAvailableGiB: 7.0 }); c.observe(t, 0);
    const v = c.evaluate({ agentId: "v8", telemetry: t, nowS: 10, activeAgents: 0, reservedGiB: 0 });
    assert.equal(v.decision, "admit"); assert.equal(v.state, "normal");
  }
  // 9 stale > 30
  {
    const c = enforceController();
    const v = c.evaluate({ agentId: "v9", telemetry: baselineTelemetry({ telemetryAgeS: 31 }), nowS: 100 });
    assert.equal(v.decision, "defer"); assert.equal(v.reason, "stale-telemetry");
  }
  // 10 age == 30 is fresh
  {
    const c = enforceController();
    const v = c.evaluate({ agentId: "v10", telemetry: baselineTelemetry({ telemetryAgeS: 30 }), nowS: 100, activeAgents: 0, reservedGiB: 0 });
    assert.equal(v.decision, "admit");
  }
  // 11 defer with full queue rejects
  {
    const c = enforceController(); const t = baselineTelemetry({ memAvailableGiB: 7.9 }); prime(c, t);
    const v = c.evaluate({ agentId: "v11", telemetry: t, nowS: 30, activeAgents: 1, reservedGiB: 1, queuedRequests: 16 });
    assert.equal(v.decision, "reject"); assert.equal(v.reason, "queue-full");
  }
  // 12 wait == 900 stays queued
  {
    const c = enforceController();
    const v = c.evaluate({ agentId: "v12", telemetry: base, nowS: 100, activeAgents: 6, reservedGiB: 6, waitS: 900, alreadyQueued: true });
    assert.equal(v.decision, "defer"); assert.equal(v.reason, "global-cap");
  }
  // 13 wait > 900 expires
  {
    const c = enforceController();
    const v = c.evaluate({ agentId: "v13", telemetry: base, nowS: 100, waitS: 901, alreadyQueued: true });
    assert.equal(v.decision, "reject"); assert.equal(v.reason, "max-wait-exceeded");
  }
  // 14 global cap
  {
    const c = enforceController();
    const v = c.evaluate({ agentId: "v14", telemetry: base, nowS: 100, activeAgents: 6, reservedGiB: 6 });
    assert.equal(v.decision, "defer"); assert.equal(v.reason, "global-cap");
  }
  // 15 per-class LARGE cap
  {
    const c = enforceController();
    const v = c.evaluate({ agentId: "v15", telemetry: base, nowS: 100, footprintClass: "LARGE", activeAgents: 3, reservedGiB: 5, activeByClass: { LARGE: 2 } });
    assert.equal(v.decision, "defer"); assert.equal(v.reason, "class-cap");
  }
  // 16 host-wide pool binds before instance class count
  {
    const c = enforceController();
    const v = c.evaluate({ agentId: "v16", telemetry: base, nowS: 100, footprintClass: "LARGE", activeAgents: 1, reservedGiB: 7.5, activeByClass: { LARGE: 1 } });
    assert.equal(v.decision, "defer"); assert.equal(v.reason, "pool-exhausted");
  }
  // 17 mem-some avg300 throttle row
  {
    const c = enforceController(); const t = baselineTelemetry({ psiMemSomeAvg300: 10 }); prime(c, t);
    const v = c.evaluate({ agentId: "v17", telemetry: t, nowS: 30, activeAgents: 1, reservedGiB: 1 });
    assert.equal(v.decision, "defer"); assert.equal(v.state, "throttle");
  }
  // 18 swap stop boundary
  {
    const c = enforceController();
    const v = c.evaluate({ agentId: "v18", telemetry: baselineTelemetry({ swapRateMiBPer30s: 64 }), nowS: 100 });
    assert.equal(v.decision, "reject"); assert.equal(v.reason, "critical-pressure");
  }
  // 19 expired reservation reaped, fresh one written atomically
  {
    const c = enforceController();
    const first = c.evaluate({ agentId: "v19", telemetry: base, nowS: 100, activeAgents: 0 });
    assert.equal(first.decision, "admit"); assert.equal(c.reservations.length, 1);
    const v = c.evaluate({ agentId: "v19", telemetry: base, nowS: 100 + 1801, activeAgents: 0 });
    assert.equal(v.decision, "admit"); assert.equal(v.reservation?.startedAtS, 1901);
    assert.equal(c.reservations.length, 1); assert.equal(c.reservedGiB(), 1);
  }
  // 20 stop cooldown (since_stop_exit == 60 < 120), then re-admit after cooldown
  {
    const c = enforceController();
    c.observe(baselineTelemetry({ memAvailableGiB: 3.9 }), 0);
    c.observe(base, 10);
    // exit hold completes at t=70 (stop exit); at t=130 since_stop_exit == 60 < 120 cooldown
    const exiting = c.evaluate({ agentId: "v20", telemetry: base, nowS: 70, activeAgents: 0, reservedGiB: 0 });
    assert.equal(exiting.decision, "defer"); assert.equal(exiting.reason, "stop-cooldown");
    const cooling = c.evaluate({ agentId: "v20", telemetry: base, nowS: 130, activeAgents: 0, reservedGiB: 0 });
    assert.equal(cooling.decision, "defer"); assert.equal(cooling.reason, "stop-cooldown");
    const after = c.evaluate({ agentId: "v20", telemetry: base, nowS: 190, activeAgents: 0, reservedGiB: 0 });
    assert.equal(after.decision, "admit");
  }
  // 21 io full avg300 throttle row
  {
    const c = enforceController(); const t = baselineTelemetry({ psiIoFullAvg300: 5 }); prime(c, t);
    const v = c.evaluate({ agentId: "v21", telemetry: t, nowS: 30, activeAgents: 1, reservedGiB: 1 });
    assert.equal(v.decision, "defer"); assert.equal(v.state, "throttle");
  }
  // 22 lock unavailable -> defer, no reservation
  {
    const c = enforceController();
    const v = c.evaluate({ agentId: "v22", telemetry: base, nowS: 100, lockUnavailable: true });
    assert.equal(v.decision, "defer"); assert.equal(v.reason, "lock-timeout"); assert.equal(c.reservations.length, 0);
  }
  // 23 mode off bypasses critical
  {
    const c = new AgentAdmissionController({ mode: "off" });
    const v = c.evaluate({ agentId: "v23", telemetry: baselineTelemetry({ memAvailableGiB: 3.9 }), nowS: 100 });
    assert.equal(v.decision, "admit"); assert.equal(v.reason, "disabled"); assert.equal(c.reservations.length, 0);
  }
  // 24 dry_run computes reject, executes admit, reserves nothing
  {
    const c = new AgentAdmissionController({ mode: "dry_run" });
    const v = c.evaluate({ agentId: "v24", telemetry: baselineTelemetry({ memAvailableGiB: 3.9 }), nowS: 100 });
    assert.equal(v.computedDecision, "reject"); assert.equal(v.reason, "critical-pressure"); assert.equal(v.decision, "admit"); assert.equal(c.reservations.length, 0);
  }
  // 25 thin-pool stop boundary
  {
    const c = enforceController();
    const v = c.evaluate({ agentId: "v25", telemetry: baselineTelemetry({ thinDataPct: 95 }), nowS: 100 });
    assert.equal(v.decision, "reject"); assert.equal(v.reason, "critical-pressure");
  }
  // 26 mem-some avg10 throttle row
  {
    const c = enforceController(); const t = baselineTelemetry({ psiMemSomeAvg10: 25 }); prime(c, t);
    const v = c.evaluate({ agentId: "v26", telemetry: t, nowS: 30, activeAgents: 1, reservedGiB: 1 });
    assert.equal(v.decision, "defer"); assert.equal(v.state, "throttle");
  }
  // 27 swap throttle boundary
  {
    const c = enforceController(); const t = baselineTelemetry({ swapRateMiBPer30s: 32 }); prime(c, t);
    const v = c.evaluate({ agentId: "v27", telemetry: t, nowS: 30, activeAgents: 1, reservedGiB: 1 });
    assert.equal(v.decision, "defer"); assert.equal(v.state, "throttle");
  }
  // queued request during Stop defers (critical-wait), never rejects on the spike
  {
    const c = enforceController();
    const v = c.evaluate({ agentId: "queued", telemetry: baselineTelemetry({ memAvailableGiB: 3.9 }), nowS: 100, alreadyQueued: true, waitS: 10 });
    assert.equal(v.decision, "defer"); assert.equal(v.reason, "critical-wait");
  }
  // missing telemetry and negative age (clock skew) are stale, never admit
  {
    const c = enforceController();
    assert.equal(c.evaluate({ agentId: "miss", telemetry: null, nowS: 100 }).reason, "stale-telemetry");
    assert.equal(c.evaluate({ agentId: "skew", telemetry: baselineTelemetry({ telemetryAgeS: -1 }), nowS: 100 }).reason, "stale-telemetry");
    assert.equal(c.evaluate({ agentId: "partial", telemetry: { memAvailableGiB: 16 }, nowS: 100 }).reason, "stale-telemetry");
  }
});

void test("admission settings parse and validate (default off when absent)", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-admission-settings-"));
  const path = join(dir, "settings.json");
  writeFileSync(path, JSON.stringify({ admission: { mode: "enforce", footprintClass: "LARGE", retryDelayMs: 250 } }));
  assert.deepEqual(loadSettings(path).admission, { mode: "enforce", footprintClass: "LARGE", retryDelayMs: 250 });
  writeFileSync(path, JSON.stringify({ admission: { mode: "sometimes" } }));
  assert.throws(() => loadSettings(path), /admission\.mode/);
  writeFileSync(path, JSON.stringify({ concurrency: 2 }));
  assert.equal(loadSettings(path).admission, undefined);
});

void test("scheduler admission: parallel spawns never exceed the pool budget", async () => {
  const controller = new AgentAdmissionController({ mode: "enforce", retryDelayMs: 5, telemetry: () => baselineTelemetry() });
  let running = 0; let peak = 0; let peakReserved = 0;
  const releases: Array<() => void> = [];
  const scheduler = new FairAgentScheduler(async ({ prompt }) => {
    running += 1; peak = Math.max(peak, running); peakReserved = Math.max(peakReserved, controller.reservedGiB());
    await new Promise<void>((resolve) => releases.push(resolve));
    running -= 1;
    return prompt;
  }, 16, undefined, controller);
  scheduler.addRun("race", 8);
  const spawned = Array.from({ length: 10 }, (_v, i) => scheduler.spawn("race", `a${String(i)}`, { label: `a${String(i)}`, cwd: "/repo", tools: [] }));
  await tick(30);
  assert.ok(peak <= 6, `peak concurrent ${String(peak)} exceeds global cap`);
  assert.ok(peakReserved <= 8, `peak reserved ${String(peakReserved)}GiB exceeds pool`);
  assert.equal(controller.reservations.length, peak);
  let settled = 0;
  for (const item of spawned) void item.result.then(() => { settled += 1; });
  for (let guard = 0; guard < 100 && settled < 10; guard += 1) { for (const release of releases.splice(0)) release(); await tick(15); }
  const results = await Promise.all(spawned.map((s) => s.result));
  assert.ok(results.every((r) => r.ok));
  assert.equal(controller.reservations.length, 0, "reservation leak after completion");
});

void test("scheduler admission: cancel and failure release reservations", async () => {
  const controller = new AgentAdmissionController({ mode: "enforce", retryDelayMs: 5, telemetry: () => baselineTelemetry() });
  const scheduler = new FairAgentScheduler(async ({ prompt, signal }) => {
    if (prompt === "boom") throw new Error("runner failed");
    await new Promise<void>((_resolve, reject) => { signal.addEventListener("abort", () => { reject(new Error("aborted")); }, { once: true }); });
    return prompt;
  }, 4, undefined, controller);
  scheduler.addRun("leak", 4);
  const hanging = scheduler.spawn("leak", "hang", { label: "hang", cwd: "/repo", tools: [] });
  const failing = scheduler.spawn("leak", "boom", { label: "boom", cwd: "/repo", tools: [] });
  await tick();
  assert.equal(controller.reservations.length, 1);
  assert.equal((await failing.result).ok, false);
  scheduler.cancel(hanging.id);
  assert.equal((await hanging.result).ok, false);
  assert.equal(controller.reservations.length, 0, "reservation leaked on cancel/fail");
});

void test("scheduler admission: critical pressure rejects with admission token, runner never runs", async () => {
  const controller = new AgentAdmissionController({ mode: "enforce", retryDelayMs: 5, telemetry: () => baselineTelemetry({ memAvailableGiB: 3.9 }) });
  let ran = false;
  const scheduler = new FairAgentScheduler(async () => { ran = true; return "x"; }, 4, undefined, controller);
  scheduler.addRun("crit", 4);
  const spawned = scheduler.spawn("crit", "p", { label: "p", cwd: "/repo", tools: [] });
  const result = await spawned.result;
  if (result.ok) assert.fail("expected admission rejection");
  else { assert.equal(result.error.code, "ADMISSION_REJECTED"); assert.match(result.error.message, /critical-pressure/); }
  assert.equal(ran, false);
  assert.equal(controller.reservations.length, 0);
});

void test("scheduler admission: stale telemetry defers, fresh telemetry re-admits", async () => {
  let telemetry: AdmissionTelemetry | null = null;
  const controller = new AgentAdmissionController({ mode: "enforce", retryDelayMs: 5, telemetry: () => telemetry });
  const started: string[] = [];
  const scheduler = new FairAgentScheduler(async ({ prompt }) => { started.push(prompt); return prompt; }, 4, undefined, controller);
  scheduler.addRun("stale", 4);
  const spawned = scheduler.spawn("stale", "p", { label: "p", cwd: "/repo", tools: [] });
  await tick(40);
  assert.deepEqual(started, [], "agent started on stale telemetry");
  telemetry = baselineTelemetry();
  const result = await spawned.result;
  assert.equal(result.ok, true);
  assert.deepEqual(started, ["p"]);
  assert.equal(controller.reservations.length, 0);
});

void test("scheduler admission: restoreRun re-reserves running agents and releases on settle", async () => {
  const controller = new AgentAdmissionController({ mode: "enforce", retryDelayMs: 5, telemetry: () => baselineTelemetry() });
  const scheduler = new FairAgentScheduler(async () => "unused", 4, undefined, controller);
  scheduler.restoreRun("restored", 4, [
    { id: "restored:7", label: "old", state: "running", options: { label: "old", cwd: "/repo", tools: [] } },
    { id: "restored:8", label: "done", state: "completed", options: { label: "done", cwd: "/repo", tools: [] } },
  ]);
  assert.equal(controller.reservation("restored:7")?.estGiB, 1);
  assert.equal(controller.reservation("restored:8"), undefined);
  scheduler.cancel("restored:7");
  assert.equal(controller.reservations.length, 0, "restored reservation leaked on cancel/settle");
});

void test("scheduler admission: off mode preserves legacy behavior (no reservations)", async () => {
  const controller = new AgentAdmissionController({ mode: "off", telemetry: () => baselineTelemetry({ memAvailableGiB: 0.1 }) });
  const scheduler = new FairAgentScheduler(async ({ prompt }) => prompt, 4, undefined, controller);
  scheduler.addRun("off", 4);
  const spawned = scheduler.spawn("off", "p", { label: "p", cwd: "/repo", tools: [] });
  assert.equal((await spawned.result).ok, true);
  assert.equal(controller.reservations.length, 0);
});

void test("scheduler admission: dry_run emits one structured decision line; off emits none", async () => {
  const lines: string[] = [];
  const controller = new AgentAdmissionController({
    mode: "dry_run", nowS: () => 100, telemetry: () => baselineTelemetry({ memAvailableGiB: 3.9 }),
    decisionLog: (_entry, line) => { lines.push(line); },
  });
  const scheduler = new FairAgentScheduler(async ({ prompt }) => prompt, 4, undefined, controller);
  scheduler.addRun("dry", 4);
  const spawned = scheduler.spawn("dry", "p", { label: "p", cwd: "/repo", tools: [] });
  assert.equal((await spawned.result).ok, true, "dry_run must execute the agent despite computed reject");
  assert.equal(lines.length, 1, "exactly one decision line per evaluate() verdict");
  const logged = JSON.parse(lines[0] as string) as Record<string, unknown> & { signals?: Record<string, unknown> };
  assert.equal(logged.timestamp, new Date(100_000).toISOString());
  assert.equal(logged.mode, "dry_run");
  assert.equal(logged.decision, "admit");
  assert.equal(logged.computedDecision, "reject");
  assert.equal(logged.reason, "critical-pressure");
  assert.equal(logged.state, "stop");
  assert.equal(logged.agentId, spawned.id);
  assert.equal(logged.runId, "dry");
  assert.equal(logged.signals?.memAvailableGiB, 3.9);
  assert.equal(logged.signals?.psiMemSomeAvg10, 0);
  assert.equal(controller.reservations.length, 0);

  const offLines: string[] = [];
  const off = new AgentAdmissionController({ mode: "off", telemetry: () => baselineTelemetry({ memAvailableGiB: 3.9 }), decisionLog: (_e, line) => { offLines.push(line); } });
  const offScheduler = new FairAgentScheduler(async ({ prompt }) => prompt, 4, undefined, off);
  offScheduler.addRun("offlog", 4);
  assert.equal((await offScheduler.spawn("offlog", "p", { label: "p", cwd: "/repo", tools: [] }).result).ok, true);
  assert.deepEqual(offLines, [], "off mode must emit no decision lines");

  const throwing = new AgentAdmissionController({
    mode: "dry_run", telemetry: () => baselineTelemetry(),
    decisionLog: () => { throw new Error("sink exploded"); },
  });
  const throwingScheduler = new FairAgentScheduler(async ({ prompt }) => prompt, 4, undefined, throwing);
  throwingScheduler.addRun("throwlog", 4);
  assert.equal((await throwingScheduler.spawn("throwlog", "p", { label: "p", cwd: "/repo", tools: [] }).result).ok, true, "logging failure must never break dispatch");
});
