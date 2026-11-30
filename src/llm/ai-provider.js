const PRIORITY = Object.freeze({ tac: 0, distribution: 1, strategic: 2, reflection: 3 });

function queueError(code, message) {
  return Object.assign(new Error(message), { code });
}

/** Shared admission and concurrency control for all model-backed AI calls. */
export class AIProvider {
  constructor(provider, { fallbackProvider = null, maxConcurrent = 2, maxPending = 64, queueTimeoutMs = 30000, onTrace = () => {} } = {}) {
    if (!provider) throw new TypeError("AIProvider requires a provider");
    this.provider = provider;
    this.fallbackProvider = fallbackProvider;
    this.maxConcurrent = Math.min(2, Math.max(1, Math.floor(Number(maxConcurrent) || 2)));
    const pendingLimit = Number(maxPending), waitLimit = Number(queueTimeoutMs);
    this.maxPending = Number.isFinite(pendingLimit) ? Math.min(256, Math.max(0, Math.floor(pendingLimit))) : 64;
    this.queueTimeoutMs = Number.isFinite(waitLimit) ? Math.min(300000, Math.max(0, waitLimit)) : 30000;
    this.onTrace = onTrace;
    this.active = 0;
    this.queue = [];
    this.sequence = 0;
    this.activeLayers = new Set();
  }

  snapshot() {
    return { active: this.active, maxConcurrent: this.maxConcurrent, pending: this.queue.length, maxPending: this.maxPending };
  }

  supports(method) {
    return typeof this.provider?.[method] === "function" || typeof this.fallbackProvider?.[method] === "function";
  }

  #schedule(layer, task, { priority = PRIORITY[layer] ?? PRIORITY.distribution, signal, queueTimeoutMs = this.queueTimeoutMs } = {}) {
    if (signal?.aborted) return Promise.reject(queueError("llm_cancelled", "AI 请求在排队前已取消"));
    return new Promise((resolve, reject) => {
      const entry = { layer, task, priority, sequence: this.sequence++, resolve, reject, signal, enqueuedAt: Date.now(), timer: null, abort: null, started: false };
      const start = item => {
        item.started = true;
        if (item.timer) clearTimeout(item.timer);
        if (item.abort && item.signal) item.signal.removeEventListener("abort", item.abort);
        this.active++;
        this.activeLayers.add(item.layer);
        this.#trace("ai-call-start", item);
        Promise.resolve().then(item.task).finally(() => {
          this.active--;
          this.activeLayers.delete(item.layer);
          this.#trace("ai-call-end", item);
          this.#drain();
        }).then(item.resolve, item.reject);
      };
      entry.start = start;
      if (this.active < this.maxConcurrent && this.queue.length === 0 && !this.activeLayers.has(layer)) {
        start(entry);
        return;
      }
      if (this.queue.length >= this.maxPending) {
        const lowest = this.queue.reduce((candidate, item) => !candidate || item.priority > candidate.priority || item.priority === candidate.priority && item.sequence > candidate.sequence ? item : candidate, null);
        if (!lowest || entry.priority >= lowest.priority) {
          reject(queueError("llm_queue_full", "AI 请求排队已满，请稍后重试"));
          this.#trace("ai-call-rejected", entry, { reason: "queue-full" });
          return;
        }
        this.#remove(lowest);
        lowest.reject(queueError("llm_queue_preempted", "AI 请求被更高优先级请求替代"));
        this.#trace("ai-call-rejected", lowest, { reason: "preempted" });
      }
      entry.abort = () => {
        if (entry.started) return;
        this.#remove(entry);
        reject(queueError("llm_cancelled", "AI 请求在排队期间已取消"));
        this.#trace("ai-call-rejected", entry, { reason: "cancelled" });
      };
      entry.signal?.addEventListener("abort", entry.abort, { once: true });
      if (queueTimeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (entry.started) return;
          this.#remove(entry);
          reject(queueError("llm_queue_timeout", "AI 请求等待并发名额超时"));
          this.#trace("ai-call-rejected", entry, { reason: "queue-timeout" });
        }, queueTimeoutMs);
        entry.timer.unref?.();
      }
      this.queue.push(entry);
      this.#trace("ai-call-queued", entry);
      this.#drain();
    });
  }

  #remove(entry) {
    const index = this.queue.indexOf(entry);
    if (index >= 0) this.queue.splice(index, 1);
    if (entry.timer) clearTimeout(entry.timer);
    if (entry.abort && entry.signal) entry.signal.removeEventListener("abort", entry.abort);
  }

  #drain() {
    while (this.active < this.maxConcurrent && this.queue.length) {
      this.queue.sort((a, b) => a.priority - b.priority || a.sequence - b.sequence);
      const index = this.queue.findIndex(item => !this.activeLayers.has(item.layer));
      if (index < 0) return;
      const [entry] = this.queue.splice(index, 1);
      if (entry.signal?.aborted) {
        this.#remove(entry);
        entry.reject(queueError("llm_cancelled", "AI 请求在排队期间已取消"));
        continue;
      }
      entry.start(entry);
    }
  }

  #trace(type, entry, extra = {}) {
    try { this.onTrace({ type, layer: entry.layer, priority: entry.priority, ...this.snapshot(), ...extra }); } catch {}
  }

  #invoke(method, layer, args, options = {}) {
    const target = typeof this.provider?.[method] === "function" ? this.provider : this.fallbackProvider;
    if (typeof target?.[method] !== "function") return Promise.reject(queueError("llm_method_unavailable", `AI provider does not implement ${method}`));
    const execute = () => target[method](...args);
    return this.#schedule(layer, execute, options);
  }

  createAutomationPlan(args) { return this.#invoke("createAutomationPlan", "distribution", [args], { signal: args?.signal }); }
  createPlan(args) { return this.#invoke("createPlan", "distribution", [args], { signal: args?.signal }); }
  createStrategy(args) { return this.#invoke("createStrategy", "strategic", [args], { signal: args?.signal }); }
  createTactics(args) { return this.#invoke("createTactics", "tac", [args], { priority: PRIORITY.tac, signal: args?.signal, queueTimeoutMs: 3000 }); }
  createReflection(args) { return this.#invoke("createReflection", "reflection", [args], { priority: PRIORITY.reflection, signal: args?.signal }); }
  complete(layer, ...args) {
    const options = args.at(-1);
    return this.#invoke("complete", layer, [layer, ...args], { priority: PRIORITY[layer] ?? PRIORITY.distribution, signal: options?.signal });
  }
}

export { PRIORITY as AI_PRIORITY };
