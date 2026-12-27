import { discover } from './discovery.mjs';
import { probeProxy } from './probe.mjs';
import { createRelay } from './relay.mjs';
import { readConfig } from '../config.mjs';

const OWNER = Symbol.for('dsh-auto-proxy.owner');

export class ProxyController {
  constructor({ native, discovery = discover, probe = probeProxy, relayFactory = createRelay, logger = console }) {
    this.native = native; this.discovery = discovery; this.probe = probe; this.relayFactory = relayFactory; this.logger = logger;
    this.state = { phase: 'disabled', message: '自动代理已关闭。', upstream: null, entry: null, source: null, checkedAt: null, warnings: [] };
    this.config = { enabled: true, manualProxy: '', interval: 10 };
    this.baseWarnings = [];
    this.discoveryWarnings = [];
    this.nextCheck = 0;
  }

  snapshot() { return structuredClone(this.state); }

  mergedWarnings() {
    return [...new Set([...(this.baseWarnings ?? []), ...(this.discoveryWarnings ?? [])])];
  }

  async sync(raw) {
    if (this.disposed) return;
    let config;
    try { config = readConfig(raw); }
    catch (error) { await this.stop(); this.state.phase = 'error'; this.state.message = error.message; return; }
    const changed = config.manualProxy !== this.config.manualProxy;
    const intervalChanged = config.interval !== this.config.interval;
    this.config = config;
    if (!config.enabled) {
      if (this.state.phase === 'disabled' && !this.relay && !this.restore && !this.pending && globalThis[OWNER] !== this) return;
      await this.stop(); return;
    }
    if (changed) { this.abort?.abort(); await this.pending; }
    if (changed || intervalChanged) this.nextCheck = 0;
    if (Date.now() >= this.nextCheck && !this.pending) {
      this.refresh({ background: !changed && !intervalChanged && this.state.phase === 'connected' });
    }
  }

  refresh({ background = false } = {}) {
    if (this.disposed || !this.config.enabled || this.pending) return this.pending;
    const abort = new AbortController(); this.abort = abort;
    const keepConnected = background && this.state.phase === 'connected' && Boolean(this.restore) && Boolean(this.state.upstream);
    if (!keepConnected) {
      this.state.phase = 'checking';
      this.state.message = this.restore ? '正在验证代理及 GitHub 连通性。' : '正在检测本机代理端口。';
    }
    const task = async () => {
      try {
        // Routine health check while already cleanly connected: verify current upstream first
        // so Windows does not spawn reg.exe/powershell.exe every interval when healthy.
        if (keepConnected && !(this.discoveryWarnings?.length)) {
          try {
            const result = await this.probe(this.state.upstream, { signal: abort.signal });
            if (abort.signal.aborted || this.disposed) return;
            this.state = { ...this.state, phase: 'connected', githubStatus: result?.status ?? null, checkedAt: new Date().toISOString(), warnings: this.mergedWarnings(), message: '已连接代理，GitHub HTTPS 检测成功。' };
            return;
          } catch {
            if (abort.signal.aborted || this.disposed) return;
          }
        }
        const entryPort = this.relay?.url ? new URL(this.relay.url).port : null;
        const warnings = [];
        const discovered = await this.discovery({ ...this.config, onWarning: message => warnings.push(message) });
        if (abort.signal.aborted || this.disposed) return;
        this.discoveryWarnings = [...new Set(warnings)];
        this.state.warnings = this.mergedWarnings();
        const candidates = discovered.filter(item => item?.url && (!entryPort || new URL(item.url).port !== entryPort));
        candidates.sort((a, b) => Number(b.url === this.state.upstream) - Number(a.url === this.state.upstream));
        let selected, result;
        // Bound concurrent probes and stop after the first successful group.
        for (let start = 0; start < candidates.length && !selected; start += 3) {
          const group = candidates.slice(start, start + 3);
          const results = await Promise.allSettled(group.map(item => this.probe(item.url, { signal: abort.signal })));
          if (abort.signal.aborted || this.disposed) return;
          const index = results.findIndex(item => item.status === 'fulfilled');
          if (index >= 0) { selected = group[index]; result = results[index].value; }
        }
        if (abort.signal.aborted || this.disposed) return;
        if (!selected) {
          await this.release();
          this.state = { ...this.state, phase: 'offline', upstream: null, entry: null, source: null, githubStatus: null, checkedAt: new Date().toISOString(), warnings: this.mergedWarnings(),
            message: '未找到能访问 GitHub 的本机代理端口，DSH 仍在直连。请确认代理软件正在运行且节点可用，或手动指定端口。' };
          return;
        }
        // Only bind the local relay once a working upstream proxy has passed the GitHub probe.
        if (!this.relay) this.relay = await this.relayFactory();
        if (abort.signal.aborted || this.disposed) return;
        // Point the relay at the winner *before* DSH starts using it.
        this.relay.setUpstream(selected.url);
        await this.engage();
        if (abort.signal.aborted || this.disposed || this.state.phase === 'error') return;
        this.state = { ...this.state, phase: 'connected', upstream: selected.url, source: selected.source ?? null, entry: this.relay?.url ?? null,
          githubStatus: result?.status ?? null, checkedAt: new Date().toISOString(), warnings: this.mergedWarnings(), message: '已连接代理，GitHub HTTPS 检测成功。' };
      } catch (error) {
        if (!abort.signal.aborted && !this.disposed) {
          await this.release();
          this.state = { ...this.state, phase: 'error', upstream: null, entry: null, source: null, checkedAt: new Date().toISOString(), warnings: this.mergedWarnings(), message: error.message };
        }
      } finally { this.nextCheck = Date.now() + this.config.interval * 1000; }
    };
    this.pending = task().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  // Install the relay as DSH's proxy. Idempotent: an engaged relay only needs a new upstream.
  async engage() {
    if (this.restore) return;
    if (globalThis[OWNER] && globalThis[OWNER] !== this) {
      await this.release();
      this.state = { ...this.state, phase: 'error', upstream: null, entry: null, source: null, message: '另一个自动代理插件实例已启用，请只保留一个实例。' };
      return;
    }
    globalThis[OWNER] = this;
    try {
      const entry = this.relay.url;
      const noProxy = process.env.no_proxy?.trim() || process.env.NO_PROXY?.trim() || '';
      const env = { get: key => {
        const value = ({ http_proxy: entry, https_proxy: entry, no_proxy: noProxy })[key];
        return value === undefined ? undefined : { value };
      } };
      this.restore = await this.native.installProxyFromEnvironment(env, () => {});
      // Do not assume that changing global fetch also updated web_fetch's policy.
      const route = this.native.proxyRouteFor(new URL('https://github.com/'));
      if (!route.proxied || route.proxy !== entry) throw new Error('DSH 原生页面抓取未接入当前代理策略。请检查 NO_PROXY 是否包含 GitHub 或 *。');
      const overlay = this.native.proxyEnvironmentForChild();
      const warnings = [];
      if (['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY'].some(key => overlay[key] !== undefined && overlay[key] !== entry)) warnings.push('DSH 启动时已有代理变量：原生命令子进程可能仍沿用原设置；本插件不覆盖其原始策略。');
      this.baseWarnings = warnings;
      this.state.entry = entry;
      this.state.warnings = this.mergedWarnings();
    } catch (error) {
      await this.release();
      this.state = { ...this.state, phase: 'error', upstream: null, entry: null, source: null, message: error.message };
    }
  }

  // Undo everything this controller did to DSH's networking. Safe to call from inside a probe task.
  async release() {
    const restore = this.restore; this.restore = undefined;
    const draining = restore?.();
    const relay = this.relay; this.relay = undefined;
    await relay?.close();
    await draining;
    this.baseWarnings = [];
    if (globalThis[OWNER] === this) delete globalThis[OWNER];
    this.state.entry = null;
  }

  async stop() {
    this.abort?.abort();
    await this.pending;
    await this.release();
    this.discoveryWarnings = [];
    this.state = { phase: 'disabled', message: '自动代理已关闭，已恢复 DSH 原代理策略。', upstream: null, entry: null, source: null, checkedAt: null, warnings: [] };
  }

  async dispose() { this.disposed = true; await this.stop(); }
}
