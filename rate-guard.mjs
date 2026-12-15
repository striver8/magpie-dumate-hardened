// rate-guard.mjs —— 百度搭子插件的限流护栏（可直接被 magpie provider 插件 import）
//
// 解决的问题：上游对「一个 bceAccountId」只有一个低频交互窗口，窗口内跑第二个 agent 回合
// 就回 429 {"code":"user_rate_limit_exceeded"}，且**只给自定义头** guard-retry-after-ms。
//
// 三个组件：
//   1) AccountGate   同一账号串行（同时只 1 个在飞请求）+ 窗口令牌（默认 90s 1 次新回合）
//   2) parseCooldown 解析 guard-retry-after-ms / retry-after / HTTP-date → 毫秒，写回标准头
//   3) CooldownStore 账号级冷却落盘（跨进程、跨重启生效）
//
// 用法（插件 fetch 包装里）：
//   const gate = new AccountGate({ windowMs: 90_000 })
//   await gate.acquire(accountId, { turnKey })          // turnKey = 同一个 agent 回合内保持不变
//   try { return await doFetch() } finally { gate.release(accountId) }
//   if (res.status === 429) { const ms = parseCooldown(res); store.freeze(accountId, ms) }

import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs"
import { homedir } from "node:os"
import { join, dirname } from "node:path"

// ── 1) 冷却解析 ───────────────────────────────────────────────────────────────
export const MIN_COOLDOWN_MS = 1_000
/** 上游给过 14h，别钳到 60s；上限 6h 防止荒谬值把账号钉死。 */
export const MAX_COOLDOWN_MS = 6 * 60 * 60_000

/**
 * 从 429 响应算冷却毫秒。
 * 优先级：guard-retry-after-ms（百度搭子实际用的，毫秒）
 *        > retry-after（秒 或 HTTP-date）> 退避表 [5s, 20s, 60s]。
 */
export function parseCooldown(res, attempt = 0, now = Date.now) {
  const guard = res?.headers?.get?.("guard-retry-after-ms")
  if (guard != null && /^\d+$/.test(String(guard).trim())) {
    const ms = Number(String(guard).trim())
    if (Number.isFinite(ms)) return clamp(ms)
  }
  const ra = res?.headers?.get?.("retry-after")
  let secs = NaN
  if (ra != null) {
    const t = String(ra).trim()
    secs = /^\d+$/.test(t) ? Number(t) : (Date.parse(t) - now()) / 1000
  }
  const fallback = [5_000, 20_000, 60_000][attempt] ?? 60_000
  return clamp(Number.isFinite(secs) ? secs * 1000 : fallback)
}

function clamp(ms) {
  return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, Math.round(ms)))
}

/** 把冷却写回标准头（宿主只认这个）。原响应头不可变时返回新的 Headers。 */
export function withRetryAfter(res, ms) {
  const headers = new Headers(res?.headers ?? {})
  headers.set("retry-after", String(Math.ceil(ms / 1000)))
  headers.set("x-dumate-cooldown-ms", String(ms))
  return { status: res.status, statusText: res.statusText, headers }
}

// ── 2) 账号级闸门 ─────────────────────────────────────────────────────────────
export class AccountGate {
  /**
   * @param {{windowMs?: number, maxWaitMs?: number, clock?: () => number, sleep?: (ms:number)=>Promise<void>}} [o]
   *   windowMs  一个账号两次「新回合」之间的最小间隔（实测 90s 能稳定过）
   *   maxWaitMs 排队上限，超时直接抛 429 让宿主换号，而不是无限等
   */
  constructor({ windowMs = 90_000, maxWaitMs = 120_000, clock = Date.now, sleep } = {}) {
    this.windowMs = windowMs
    this.maxWaitMs = maxWaitMs
    this.clock = clock
    this.sleep = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
    /** accountId → { busy:boolean, queue:Array<{turnKey,resolve,reject}>, lastTurnKey, lastTurnAt } */
    this.state = new Map()
  }

  st(id) {
    let s = this.state.get(id)
    if (!s) {
      s = { busy: false, queue: [], lastTurnKey: "", lastTurnAt: 0 }
      this.state.set(id, s)
    }
    return s
  }

  /**
   * 取到执行权才返回；同一 turnKey 的续跑（多步工具调用）**不消耗**窗口令牌。
   * @param {string} accountId
   * @param {{turnKey?: string}} [o]
   */
  async acquire(accountId, { turnKey = "" } = {}) {
    const s = this.st(accountId)
    const deadline = this.clock() + this.maxWaitMs
    const sameTurn = turnKey && s.lastTurnKey === turnKey
    while (s.busy || (!sameTurn && this.waitedSinceLastTurn(s) < this.windowMs)) {
      if (this.clock() > deadline) {
        const err = new Error("DuMate 账号窗口排队超时，请换号或稍后再试")
        err.code = "rate_limited"
        err.status = 429
        err.accountId = accountId
        throw err
      }
      const need = s.busy
        ? 250
        : Math.max(250, this.windowMs - this.waitedSinceLastTurn(s))
      await this.sleep(Math.min(need, 5_000))
    }
    s.busy = true
    if (turnKey) {
      s.lastTurnKey = turnKey
      s.lastTurnAt = this.clock()
    }
    return { accountId, turnKey, sameTurn }
  }

  waitedSinceLastTurn(s) {
    return s.lastTurnAt ? this.clock() - s.lastTurnAt : this.windowMs
  }

  release(accountId) {
    const s = this.st(accountId)
    s.busy = false
  }

  /** 被 429 时调用：把该账号的窗口推后冷却时长。 */
  penalize(accountId, cooldownMs, { turnKey = "" } = {}) {
    const s = this.st(accountId)
    s.lastTurnAt = this.clock() + cooldownMs - this.windowMs
    s.lastTurnKey = turnKey
  }

  stats() {
    const out = {}
    for (const [id, s] of this.state) out[id] = { busy: s.busy, sinceLastTurnMs: this.waitedSinceLastTurn(s) }
    return out
  }
}

// ── 3) 冷却落盘（跨进程 / 跨重启） ───────────────────────────────────────────
export function defaultCooldownFile() {
  return join(homedir(), ".cache", "magpie", "dumate-cooldown.json")
}

export class CooldownStore {
  constructor({ file = defaultCooldownFile(), clock = Date.now } = {}) {
    this.file = file
    this.clock = clock
    this.map = this.load()
  }

  load() {
    try {
      const j = JSON.parse(readFileSync(this.file, "utf8"))
      return new Map(Object.entries(j && typeof j === "object" ? j : {}))
    } catch {
      return new Map()
    }
  }

  /** @returns {number} 剩余冷却毫秒，0 表示可用 */
  remaining(accountId) {
    const until = Number(this.map.get(accountId) || 0)
    return Math.max(0, until - this.clock())
  }

  freeze(accountId, ms) {
    const until = this.clock() + clamp(ms)
    this.map.set(accountId, until)
    this.save()
    return until
  }

  thaw(accountId) {
    this.map.delete(accountId)
    this.save()
  }

  save() {
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const tmp = this.file + "." + process.pid + ".tmp"
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.map)), { mode: 0o600 })
      renameSync(tmp, this.file)
      return true
    } catch {
      return false // 写失败不影响主流程；旧文件仍完整
    }
  }
}

// ── 4) 组合入口：插件里只调这一个 ────────────────────────────────────────────
export function createRateGuard({ windowMs = 90_000, maxWaitMs = 120_000, cooldownFile, clock = Date.now } = {}) {
  const gate = new AccountGate({ windowMs, maxWaitMs, clock })
  const store = new CooldownStore({ file: cooldownFile ?? defaultCooldownFile(), clock })

  /** 选一个当前没冷却的账号；都冷却则返回剩余最短的那个（让宿主看到真实等待）。 */
  function pickAccount(accounts) {
    const list = Array.isArray(accounts) ? accounts.filter(Boolean) : []
    if (!list.length) return { accountId: "", waitMs: 0 }
    let best = list[0], bestWait = store.remaining(list[0])
    for (const id of list) {
      const w = store.remaining(id)
      if (w < bestWait) { best = id; bestWait = w }
    }
    return { accountId: best, waitMs: bestWait }
  }

  return { gate, store, pickAccount, parseCooldown, withRetryAfter }
}
