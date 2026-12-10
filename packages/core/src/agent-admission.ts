import { readFileSync } from "node:fs";

/**
 * Pi-Herdr resource admission control (spec: agent-admission-control.md, OPS-20).
 * Pure and deterministic given an injected telemetry snapshot and clock (seconds):
 * no host reads happen inside the decision except through the optional `telemetry`
 * provider the scheduler injects. The check-and-reserve step is synchronous, so
 * inside one process the scheduler dispatch loop is the atomic mechanism; across
 * processes the caller wraps `evaluate` in its lock and maps a lock timeout to
 * `lockUnavailable` (DEFER `lock-timeout`), never to a node failure.
 */
export type AdmissionMode = "off" | "dry_run" | "enforce";
export type AdmissionFootprintClass = "SMALL" | "MEDIUM" | "LARGE";
export type AdmissionDecision = "admit" | "defer" | "reject";
export type AdmissionStateName = "normal" | "throttle" | "stop";
export type AdmissionReason =
  | "disabled" | "admitted" | "throttle-single" | "stale-telemetry" | "critical-pressure" | "critical-wait"
  | "stop-active" | "stop-cooldown" | "global-cap" | "class-cap" | "pool-exhausted" | "queue-full"
  | "max-wait-exceeded" | "lock-timeout";

export interface AdmissionTelemetry {
  memAvailableGiB?: number | undefined;
  psiMemSomeAvg10?: number | undefined; psiMemSomeAvg60?: number | undefined; psiMemSomeAvg300?: number | undefined;
  psiMemFullAvg10?: number | undefined; psiMemFullAvg300?: number | undefined;
  psiIoSomeAvg10?: number | undefined; psiIoFullAvg300?: number | undefined;
  swapRateMiBPer30s?: number | undefined;
  thinDataPct?: number | undefined; thinMetaPct?: number | undefined;
  telemetryAgeS?: number | undefined;
}

export const ADMISSION_CONSTANTS = Object.freeze({
  memAvailableStopGiB: 4, memAvailableThrottleGiB: 8,
  memAvailableExitStopGiB: 6, memAvailableExitThrottleGiB: 10,
  swapThrottleMiBPer30s: 32, swapStopMiBPer30s: 64, swapExitMiBPer30s: 16,
  enterHoldS: 30, exitHoldS: 60, stopCooldownS: 120,
  telemetryMaxAgeS: 30, telemetryStaleBelowS: 0,
  globalMaxActive: 6,
  capSmall: 6, capMedium: 4, capLarge: 2,
  queueMaxSize: 16, queueMaxWaitS: 900,
  reservationTtlS: 1800, lockTimeoutMs: 5000,
  agentPoolReserveGiB: 8,
  estSmallGiB: 0.5, estMediumGiB: 1.0, estLargeGiB: 2.0,
  // Thin-pool exits are not pinned by the spec constants table; exit at the
  // level below preserves hysteresis (Stop clears at the Throttle enter line).
  thinDataStopPct: 95, thinDataStopExitPct: 85, thinDataThrottlePct: 85, thinDataThrottleExitPct: 75,
  thinMetaStopPct: 80, thinMetaStopExitPct: 60, thinMetaThrottlePct: 60, thinMetaThrottleExitPct: 50,
});
export type AdmissionConstants = typeof ADMISSION_CONSTANTS;

export const ADMISSION_FOOTPRINT_GIB: Readonly<Record<AdmissionFootprintClass, number>> = Object.freeze({
  SMALL: ADMISSION_CONSTANTS.estSmallGiB, MEDIUM: ADMISSION_CONSTANTS.estMediumGiB, LARGE: ADMISSION_CONSTANTS.estLargeGiB,
});
export const ADMISSION_CLASS_CAPS: Readonly<Record<AdmissionFootprintClass, number>> = Object.freeze({
  SMALL: ADMISSION_CONSTANTS.capSmall, MEDIUM: ADMISSION_CONSTANTS.capMedium, LARGE: ADMISSION_CONSTANTS.capLarge,
});

export interface AdmissionReservation {
  agentId: string; footprintClass: AdmissionFootprintClass; estGiB: number;
  startedAtS: number; heartbeatAtS: number; expiresAtS: number;
}
export interface AdmissionVerdict {
  /** Executed decision (in dry_run this is always admit). */
  decision: AdmissionDecision;
  computedDecision: AdmissionDecision;
  reason: AdmissionReason;
  state: AdmissionStateName;
  retryAfterMs?: number;
  reservation?: AdmissionReservation;
  signals?: AdmissionTelemetry;
}
export interface AdmissionDecisionLogEntry {
  timestamp: string;
  mode: AdmissionMode;
  /** Executed decision (in dry_run this is always admit). */
  decision: AdmissionDecision;
  computedDecision: AdmissionDecision;
  reason: AdmissionReason;
  state: AdmissionStateName;
  agentId: string;
  runId?: string;
  signals?: AdmissionTelemetry;
}
export type AdmissionDecisionLogSink = (entry: AdmissionDecisionLogEntry, line: string) => void;
export interface AdmissionContext {
  agentId: string;
  footprintClass?: AdmissionFootprintClass;
  priority?: "interactive" | "agent_batch" | "background";
  telemetry?: AdmissionTelemetry | null;
  nowS?: number;
  activeAgents?: number;
  activeByClass?: Partial<Record<AdmissionFootprintClass, number>>;
  /** Host-wide reserved GiB; defaults to the sum of this controller's live reservations. */
  reservedGiB?: number;
  queuedRequests?: number;
  waitS?: number;
  alreadyQueued?: boolean;
  lockUnavailable?: boolean;
}
export interface AdmissionControllerOptions {
  mode?: AdmissionMode;
  telemetry?: () => AdmissionTelemetry | null;
  nowS?: () => number;
  retryDelayMs?: number;
  defaultFootprintClass?: AdmissionFootprintClass;
  /** Structured one-line-per-decision sink; the host routes it to its workflow log. */
  decisionLog?: AdmissionDecisionLogSink;
}

type SignalDef = { id: string; level: "stop" | "throttle"; immediate: boolean; enter: (t: AdmissionTelemetry) => boolean; exit: (t: AdmissionTelemetry) => boolean };
const C = ADMISSION_CONSTANTS;
// Each signal belongs to exactly one level and carries its own enter/exit pair.
// admission state is the highest level with any active flag (never straight Stop -> Normal).
const SIGNALS: readonly SignalDef[] = [
  { id: "memStop", level: "stop", immediate: true, enter: (t) => (t.memAvailableGiB ?? Infinity) < C.memAvailableStopGiB, exit: (t) => (t.memAvailableGiB ?? 0) >= C.memAvailableExitStopGiB },
  { id: "memFull10", level: "stop", immediate: true, enter: (t) => (t.psiMemFullAvg10 ?? 0) >= 10, exit: (t) => (t.psiMemFullAvg10 ?? 0) < 5 },
  { id: "memFull300", level: "stop", immediate: true, enter: (t) => (t.psiMemFullAvg300 ?? 0) >= 5, exit: (t) => (t.psiMemFullAvg300 ?? 0) < 2 },
  { id: "swapStop", level: "stop", immediate: true, enter: (t) => (t.swapRateMiBPer30s ?? 0) >= C.swapStopMiBPer30s, exit: (t) => (t.swapRateMiBPer30s ?? 0) < C.swapExitMiBPer30s },
  { id: "thinDataStop", level: "stop", immediate: true, enter: (t) => (t.thinDataPct ?? 0) >= C.thinDataStopPct, exit: (t) => (t.thinDataPct ?? 0) < C.thinDataStopExitPct },
  { id: "thinMetaStop", level: "stop", immediate: true, enter: (t) => (t.thinMetaPct ?? 0) >= C.thinMetaStopPct, exit: (t) => (t.thinMetaPct ?? 0) < C.thinMetaStopExitPct },
  { id: "memThrottle", level: "throttle", immediate: false, enter: (t) => (t.memAvailableGiB ?? Infinity) < C.memAvailableThrottleGiB, exit: (t) => (t.memAvailableGiB ?? 0) >= C.memAvailableExitThrottleGiB },
  { id: "memSome10", level: "throttle", immediate: false, enter: (t) => (t.psiMemSomeAvg10 ?? 0) >= 25, exit: (t) => (t.psiMemSomeAvg10 ?? 0) < 10 },
  { id: "memSome60", level: "throttle", immediate: false, enter: (t) => (t.psiMemSomeAvg60 ?? 0) >= 15, exit: (t) => (t.psiMemSomeAvg60 ?? 0) < 8 },
  { id: "memSome300", level: "throttle", immediate: false, enter: (t) => (t.psiMemSomeAvg300 ?? 0) >= 10, exit: (t) => (t.psiMemSomeAvg300 ?? 0) < 5 },
  { id: "ioSome10", level: "throttle", immediate: false, enter: (t) => (t.psiIoSomeAvg10 ?? 0) >= 25, exit: (t) => (t.psiIoSomeAvg10 ?? 0) < 10 },
  { id: "ioFull300", level: "throttle", immediate: false, enter: (t) => (t.psiIoFullAvg300 ?? 0) >= 5, exit: (t) => (t.psiIoFullAvg300 ?? 0) < 2 },
  { id: "swapThrottle", level: "throttle", immediate: false, enter: (t) => (t.swapRateMiBPer30s ?? 0) >= C.swapThrottleMiBPer30s, exit: (t) => (t.swapRateMiBPer30s ?? 0) < C.swapExitMiBPer30s },
  { id: "thinDataThrottle", level: "throttle", immediate: false, enter: (t) => (t.thinDataPct ?? 0) >= C.thinDataThrottlePct, exit: (t) => (t.thinDataPct ?? 0) < C.thinDataThrottleExitPct },
  { id: "thinMetaThrottle", level: "throttle", immediate: false, enter: (t) => (t.thinMetaPct ?? 0) >= C.thinMetaThrottlePct, exit: (t) => (t.thinMetaPct ?? 0) < C.thinMetaThrottleExitPct },
];
const CORE_TELEMETRY_FIELDS = ["memAvailableGiB", "psiMemSomeAvg10", "psiMemSomeAvg60", "psiMemSomeAvg300", "psiMemFullAvg10", "psiMemFullAvg300", "psiIoSomeAvg10", "psiIoFullAvg300", "swapRateMiBPer30s"] as const;

export class AgentAdmissionController {
  readonly #reservations = new Map<string, AdmissionReservation>();
  readonly #flags = new Map(SIGNALS.map((s) => [s.id, { active: false, sinceS: null as number | null }]));
  #stopExitedAtS: number | null = null;
  readonly mode: AdmissionMode;
  readonly retryDelayMs: number;
  readonly defaultFootprintClass: AdmissionFootprintClass;
  readonly #telemetryProvider: (() => AdmissionTelemetry | null) | undefined;
  readonly #nowS: () => number;
  readonly #decisionLog: AdmissionDecisionLogSink | undefined;

  constructor(options: AdmissionControllerOptions = {}) {
    this.mode = options.mode ?? "off";
    this.retryDelayMs = options.retryDelayMs ?? 1000;
    this.defaultFootprintClass = options.defaultFootprintClass ?? "MEDIUM";
    this.#telemetryProvider = options.telemetry;
    this.#nowS = options.nowS ?? (() => Date.now() / 1000);
    this.#decisionLog = options.decisionLog;
  }

  /**
   * Emit the structured decision line for one verdict (called by the scheduler
   * dispatch site, the only place run/node identity is known). Fire-and-forget:
   * a failing sink must never break dispatch, mirroring the host log bridges.
   */
  logDecision(verdict: AdmissionVerdict, context: { agentId: string; runId?: string; nowS?: number }): void {
    const sink = this.#decisionLog;
    if (!sink) return;
    try {
      const entry: AdmissionDecisionLogEntry = {
        timestamp: new Date((context.nowS ?? this.#nowS()) * 1000).toISOString(),
        mode: this.mode,
        decision: verdict.decision,
        computedDecision: verdict.computedDecision,
        reason: verdict.reason,
        state: verdict.state,
        agentId: context.agentId,
        ...(context.runId === undefined ? {} : { runId: context.runId }),
        ...(verdict.signals === undefined ? {} : { signals: { ...verdict.signals } }),
      };
      sink(entry, JSON.stringify(entry));
    } catch { /* Logging is advisory; dispatch proceeds. */ }
  }

  nowS(): number { return this.#nowS(); }
  get reservations(): readonly AdmissionReservation[] { return [...this.#reservations.values()]; }
  reservation(agentId: string): AdmissionReservation | undefined { return this.#reservations.get(agentId); }
  reservedGiB(): number { return [...this.#reservations.values()].reduce((sum, r) => sum + r.estGiB, 0); }
  activeByClass(): Record<AdmissionFootprintClass, number> {
    const counts: Record<AdmissionFootprintClass, number> = { SMALL: 0, MEDIUM: 0, LARGE: 0 };
    for (const r of this.#reservations.values()) counts[r.footprintClass] += 1;
    return counts;
  }
  /** Current hysteresis state without evaluating a request. */
  state(): AdmissionStateName { return this.#stateName(); }

  /** Update hysteresis/cooldown from one sample; used by sampler loops and tests to prime state. */
  observe(telemetry: AdmissionTelemetry, nowS = this.#nowS()): AdmissionStateName {
    this.#updateHysteresis(telemetry, nowS);
    return this.#stateName();
  }

  release(agentId: string): boolean { return this.#reservations.delete(agentId); }
  heartbeat(agentId: string, nowS = this.#nowS()): boolean {
    const reservation = this.#reservations.get(agentId);
    if (!reservation) return false;
    reservation.heartbeatAtS = nowS;
    reservation.expiresAtS = nowS + C.reservationTtlS;
    return true;
  }
  /**
   * Register a recovered (restored) agent's reservation so its footprint is not
   * lost across a scheduler restart. No-op in off/dry_run modes.
   */
  reserveRecovered(agentId: string, footprintClass: AdmissionFootprintClass = this.defaultFootprintClass, nowS = this.#nowS()): AdmissionReservation | undefined {
    if (this.mode !== "enforce") return undefined;
    return this.#writeReservation(agentId, footprintClass, nowS);
  }

  /** Reap expired reservations (no heartbeat for > TTL). Returns reaped agent ids. */
  reapExpired(nowS = this.#nowS()): string[] {
    const reaped: string[] = [];
    for (const [id, r] of this.#reservations) {
      if (nowS - r.heartbeatAtS > C.reservationTtlS) { this.#reservations.delete(id); reaped.push(id); }
    }
    return reaped;
  }

  evaluate(ctx: AdmissionContext): AdmissionVerdict {
    const nowS = ctx.nowS ?? this.#nowS();
    if (this.mode === "off") return { decision: "admit", computedDecision: "admit", reason: "disabled", state: this.#stateName() };
    // Expiry frees footprint before any decision (vector 19); never auto-admits by itself.
    this.reapExpired(nowS);
    const telemetry = ctx.telemetry !== undefined ? ctx.telemetry : this.#telemetryProvider?.() ?? null;
    const verdict = (decision: AdmissionDecision, reason: AdmissionReason, state: AdmissionStateName, reservation?: AdmissionReservation): AdmissionVerdict => {
      const executed = this.mode === "dry_run" ? "admit" : decision;
      return { decision: executed, computedDecision: decision, reason, state, ...(executed === "defer" ? { retryAfterMs: this.retryDelayMs } : {}), ...(reservation ? { reservation } : {}), ...(telemetry ? { signals: telemetry } : {}) };
    };
    const queueBound = (v: AdmissionVerdict): AdmissionVerdict => {
      if (v.computedDecision !== "defer") return v;
      if ((ctx.queuedRequests ?? 0) >= C.queueMaxSize && !ctx.alreadyQueued) {
        return verdict("reject", "queue-full", v.state);
      }
      return v;
    };
    const alreadyQueued = ctx.alreadyQueued === true;
    // Wait bound first for queued requests: expiry is reported, never a silent drop.
    if (alreadyQueued && (ctx.waitS ?? 0) > C.queueMaxWaitS) return verdict("reject", "max-wait-exceeded", this.#stateName());
    if (ctx.lockUnavailable) return queueBound(verdict("defer", "lock-timeout", this.#stateName()));
    // Freshness: missing/incomplete, age > max, or negative age (clock skew) is stale for every class.
    const age = telemetry?.telemetryAgeS;
    const incomplete = !telemetry || CORE_TELEMETRY_FIELDS.some((f) => typeof telemetry[f] !== "number" || !Number.isFinite(telemetry[f]));
    if (incomplete || age === undefined || age > C.telemetryMaxAgeS || age < C.telemetryStaleBelowS) {
      return queueBound(verdict("defer", "stale-telemetry", this.#stateName()));
    }
    const t = telemetry;
    this.#updateHysteresis(t, nowS);
    const state = this.#stateName();
    // Critical pressure is immediate (raw signals, no enter hold).
    const critical = SIGNALS.filter((s) => s.level === "stop").some((s) => s.enter(t));
    if (critical) {
      if (alreadyQueued) return queueBound(verdict("defer", "critical-wait", "stop"));
      return verdict("reject", "critical-pressure", "stop");
    }
    if (state === "stop") return queueBound(verdict("defer", alreadyQueued ? "critical-wait" : "stop-active", state));
    if (this.#stopExitedAtS !== null && nowS - this.#stopExitedAtS < C.stopCooldownS) {
      return queueBound(verdict("defer", "stop-cooldown", state));
    }
    const footprintClass = ctx.footprintClass ?? this.defaultFootprintClass;
    const est = ADMISSION_FOOTPRINT_GIB[footprintClass];
    const activeAgents = ctx.activeAgents ?? this.#reservations.size;
    const reservedGiB = ctx.reservedGiB ?? this.reservedGiB();
    if (state === "throttle" && activeAgents >= 1) return queueBound(verdict("defer", "throttle-single", state));
    if (activeAgents >= C.globalMaxActive) return queueBound(verdict("defer", "global-cap", state));
    const byClass = ctx.activeByClass ?? this.activeByClass();
    if ((byClass[footprintClass] ?? 0) >= ADMISSION_CLASS_CAPS[footprintClass]) return queueBound(verdict("defer", "class-cap", state));
    if (reservedGiB + est > C.agentPoolReserveGiB || (t.memAvailableGiB as number) - reservedGiB - est < 0) {
      return queueBound(verdict("defer", "pool-exhausted", state));
    }
    const reservation = this.mode === "enforce" ? this.#writeReservation(ctx.agentId, footprintClass, nowS) : undefined;
    return verdict("admit", state === "throttle" ? "throttle-single" : "admitted", state, reservation);
  }

  #stateName(): AdmissionStateName {
    let throttle = false;
    for (const s of SIGNALS) {
      if (!this.#flags.get(s.id)?.active) continue;
      if (s.level === "stop") return "stop";
      throttle = true;
    }
    return throttle ? "throttle" : "normal";
  }

  #updateHysteresis(t: AdmissionTelemetry, nowS: number): void {
    const wasStop = SIGNALS.filter((s) => s.level === "stop").some((s) => this.#flags.get(s.id)?.active);
    for (const signal of SIGNALS) {
      const flag = this.#flags.get(signal.id) as { active: boolean; sinceS: number | null };
      if (!flag.active) {
        if (!signal.enter(t)) { flag.sinceS = null; continue; }
        if (signal.immediate) { flag.active = true; flag.sinceS = null; continue; }
        flag.sinceS ??= nowS;
        if (nowS - flag.sinceS >= C.enterHoldS) { flag.active = true; flag.sinceS = null; }
      } else if (signal.exit(t)) {
        flag.sinceS ??= nowS;
        if (nowS - flag.sinceS >= C.exitHoldS) { flag.active = false; flag.sinceS = null; }
      } else {
        flag.sinceS = null;
      }
    }
    const isStop = SIGNALS.filter((s) => s.level === "stop").some((s) => this.#flags.get(s.id)?.active);
    if (wasStop && !isStop) this.#stopExitedAtS = nowS;
    if (this.#stopExitedAtS !== null && nowS - this.#stopExitedAtS >= C.stopCooldownS) this.#stopExitedAtS = null;
  }

  #writeReservation(agentId: string, footprintClass: AdmissionFootprintClass, nowS: number): AdmissionReservation {
    const reservation: AdmissionReservation = {
      agentId, footprintClass, estGiB: ADMISSION_FOOTPRINT_GIB[footprintClass],
      startedAtS: nowS, heartbeatAtS: nowS, expiresAtS: nowS + C.reservationTtlS,
    };
    this.#reservations.set(agentId, reservation);
    return reservation;
  }
}

/** Parse a `/proc/pressure/*` file (`some avg10=.. avg60=.. avg300=.. total=..`). */
export function parsePressureLine(content: string, kind: "some" | "full"): { avg10?: number; avg60?: number; avg300?: number } {
  for (const line of content.split("\n")) {
    if (!line.startsWith(`${kind} `)) continue;
    const out: { avg10?: number; avg60?: number; avg300?: number } = {};
    for (const part of line.split(/\s+/)) {
      const m = /^(avg10|avg60|avg300)=([\d.]+)$/.exec(part);
      if (m) out[m[1] as "avg10" | "avg60" | "avg300"] = Number(m[2]);
    }
    return out;
  }
  return {};
}
export function parseMemAvailableGiB(meminfo: string): number | undefined {
  const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(meminfo);
  return m ? Number(m[1]) / 1024 / 1024 : undefined;
}
export function parseSwapPages(vmstat: string): number | undefined {
  let total: number | undefined;
  for (const line of vmstat.split("\n")) {
    const m = /^(pswpin|pswpout)\s+(\d+)\s*$/.exec(line.trim());
    if (m) total = (total ?? 0) + Number(m[2]);
  }
  return total;
}

/**
 * Cheap /proc telemetry provider for Linux hosts. Swap rate is the delta since the
 * previous poll, scaled to a 30 s window; the first poll reports 0 (no delta yet).
 * Thin-pool signals are absent (hosts without a thin pool have no such signal).
 * Any unreadable file yields null for that signal set, which the controller treats
 * as stale (fail closed).
 */
export function createProcTelemetryProvider(read: (path: string) => string = (p) => readFileSync(p, "utf8")): () => AdmissionTelemetry | null {
  let lastSwapPages: number | undefined;
  let lastSwapAtS: number | undefined;
  return () => {
    try {
      const nowS = Date.now() / 1000;
      const mem = parseMemAvailableGiB(read("/proc/meminfo"));
      const memPressure = read("/proc/pressure/memory");
      const ioPressure = read("/proc/pressure/io");
      const memSome = parsePressureLine(memPressure, "some");
      const memFull = parsePressureLine(memPressure, "full");
      const ioSome = parsePressureLine(ioPressure, "some");
      const ioFull = parsePressureLine(ioPressure, "full");
      const swapPages = parseSwapPages(read("/proc/vmstat"));
      let swapRateMiBPer30s: number;
      if (swapPages === undefined) return null;
      if (lastSwapPages === undefined || lastSwapAtS === undefined || nowS <= lastSwapAtS) swapRateMiBPer30s = 0;
      else swapRateMiBPer30s = Math.max(0, (swapPages - lastSwapPages) * 4 * 30 / (nowS - lastSwapAtS) / 1024);
      lastSwapPages = swapPages; lastSwapAtS = nowS;
      return {
        memAvailableGiB: mem,
        psiMemSomeAvg10: memSome.avg10, psiMemSomeAvg60: memSome.avg60, psiMemSomeAvg300: memSome.avg300,
        psiMemFullAvg10: memFull.avg10, psiMemFullAvg300: memFull.avg300,
        psiIoSomeAvg10: ioSome.avg10, psiIoFullAvg300: ioFull.avg300,
        swapRateMiBPer30s, telemetryAgeS: 0,
      };
    } catch { return null; }
  };
}
