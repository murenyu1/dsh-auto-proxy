import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';

test('状态接口先做 DSH Connection 鉴权，只接受 GET/POST', async () => {
  let source = fs.readFileSync(new URL('../index.mjs', import.meta.url), 'utf8');
  source = source.replace("import z from '@deepseek-ai/schemastery';", 'const z = undefined;');
  source = source.replace("import * as native from '@deepseek-ai/dsh-http-proxy';", 'const native = {};');
  source = source.replace("import { createConfig } from './config.mjs';", 'const createConfig = () => ({});');
  source = source.replace("'./lib/controller.mjs'", JSON.stringify(new URL('../lib/controller.mjs', import.meta.url).href));
  const { apply } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  let route, rejection = 403, legacyCalls = 0;
  const connection = { requestRejection: () => { legacyCalls++; return rejection; } };
  const cleanups = [];
  const ctx = {
    effect: callback => { cleanups.push(callback()); },
    inject: (_keys, callback) => callback({
      connection,
      webServer: { register: value => { route = value; return () => {}; } },
      effect: callback => { cleanups.push(callback()); }
    })
  };
  apply(ctx, { enabled: false });
  const call = async (method, peer) => {
    let status, data;
    await route.handler({ method }, { setHeader(key, value) { assert.equal(key, 'allow'); assert.equal(value, 'GET, POST'); }, writeHead(code, headers) { status = code; assert.equal(headers['cache-control'], 'no-store'); }, end: body => { data = JSON.parse(body); } }, peer);
    return { status, data };
  };
  try {
    assert.equal(route.auth, 'required');
    assert.equal(route.path, '/plugins/auto-proxy/state');
    assert.equal((await call('GET')).status, 403);
    assert.equal((await call('POST')).status, 403);
    rejection = undefined;
    assert.equal((await call('GET')).data.phase, 'disabled');
    assert.equal((await call('POST')).status, 202);
    assert.equal((await call('DELETE')).status, 405);
    const before = legacyCalls;
    const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal };
    for (const method of ['GET', 'POST']) {
      const ok = method === 'GET' ? 200 : 202;
      connection.admit = () => ({ rejection: 401 });
      assert.equal((await call(method, owner)).status, ok);
      connection.admit = () => ({ peer: owner });
      assert.equal((await call(method)).status, ok);
      for (const peer of [null, {}, { ...owner, principal: { kind: 'guest' } }, { ...owner, signal: AbortSignal.abort() }]) {
        assert.equal((await call(method, peer)).status, 403);
        connection.admit = () => ({ peer });
        assert.equal((await call(method)).status, 403);
        connection.admit = () => ({ peer: owner });
      }
      for (const status of [401, 403, 503]) {
        connection.admit = () => ({ rejection: status, peer: owner });
        assert.equal((await call(method)).status, status);
      }
      for (const admit of [() => undefined, () => ({ rejection: 200 }), () => { throw Error('secret'); }]) {
        connection.admit = admit;
        assert.equal((await call(method)).status, 503);
      }
    }
    assert.equal(legacyCalls, before);
    delete connection.admit;
    delete connection.requestRejection;
    assert.equal((await call('POST')).status, 503);
  } finally { for (const cleanup of cleanups.reverse()) await cleanup?.(); }
});

test('前端设置保存、相对状态路径、请求截止时间及卸载取消符合契约', async () => {
  let plugin, fields, registered, saved = 0, modelDisposed = false;
  const effects = [], requests = [];
  const values = { enabled: 'false', manualProxy: '', interval: '10' };
  class Form {
    constructor(_scope, definitions) { fields = definitions; }
    actions() { return { edit: (key, value) => { values[key] = value; }, save: () => { saved++; }, discard() {} }; }
    shell() { return { writable: true, saving: false, dirty: true }; }
    field(key) { return { text: values[key] }; }
    bind(read) { return { subscribe() {}, getSnapshot: read }; }
    dispose() { modelDisposed = true; }
  }
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useState: value => [value, () => {}], useCallback: fn => fn, useEffect: callback => effects.push(callback)
  };
  vm.runInNewContext(fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load: entry => { plugin = entry.factory(name => name === 'react' ? React : { SettingsForm: 'NativeForm', SettingsFormModel: Form }); } } },
    URL, Date, fetch: async (path, options) => { requests.push({ path, options }); return { ok: true, json: async () => ({ phase: 'disabled' }) }; }, setInterval: () => 1, clearInterval() {}, AbortController,
    AbortSignal: { timeout: ms => { assert.equal(ms, 10_000); return AbortSignal.timeout(ms); }, any: signals => AbortSignal.any(signals) }
  });
  const cleanups = [];
  plugin.apply({
    configForms: { get: key => { assert.equal(key, 'auto-proxy'); return {}; }, whileServed: (_ids, callback) => callback() },
    slots: { inject: (_name, callback) => callback(), register: (_options, render) => { registered = render; return () => {}; } },
    effect: callback => cleanups.push(callback())
  });
  try {
    const card = registered({});
    const tree = card.type(card.props);
    assert.equal(tree.type, 'NativeForm'); tree.props.onSave(); assert.equal(saved, 1);
    const parse = key => fields.find(field => field.field === key).parse;
    assert.equal(parse('enabled')('true').value, true);
    assert.equal(parse('interval')('10').value, 10);
    assert.equal(parse('interval')('0'), undefined);
    assert.equal(parse('manualProxy')('http://127.0.0.1:7897').value, 'http://127.0.0.1:7897');
    assert.equal(parse('manualProxy')('http://127.0.0.1:80').value, 'http://127.0.0.1:80');
    assert.equal(parse('manualProxy')('http://localhost').value, 'http://localhost');
    assert.equal(parse('manualProxy')('http://127.0.0.1:0'), undefined);
    assert.equal(parse('manualProxy')('socks5://127.0.0.1:7898'), undefined);
    const stopPolling = effects[0]();
    await new Promise(resolve => setImmediate(resolve));
    const button = tree.children[0].children.find(child => child?.type === 'button');
    await button.props.onClick();
    assert.deepEqual(requests.map(item => item.options.method), ['GET', 'POST']);
    for (const { path, options } of requests) {
      assert.equal(new URL(path, 'https://host.example/dsh/').pathname, '/dsh/plugins/auto-proxy/state');
      assert.equal(options.credentials, 'same-origin'); assert.equal(options.signal.aborted, false);
    }
    stopPolling(); assert.equal(requests[0].options.signal.aborted, true);
  } finally { for (const cleanup of cleanups.reverse()) cleanup?.(); }
  assert.equal(modelDisposed, true);
});

test('右侧边栏、底部胶囊与插件面板共享 ProxyStateHub 状态并支持联动', async () => {
  let plugin;
  const values = { enabled: 'false', manualProxy: '', interval: '10' };
  let saved = 0;
  class Form {
    constructor() {}
    actions() { return { edit: (key, value) => { values[key] = value; }, save: () => { saved++; }, discard() {} }; }
    shell() { return { writable: true, saving: false, dirty: false }; }
    field(key) { return { text: values[key] }; }
    bind(read) { return { subscribe: () => () => {}, getSnapshot: read }; }
    dispose() {}
  }
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useState: value => [typeof value === 'function' ? value() : value, () => {}],
    useCallback: fn => fn,
    useEffect: fn => fn()
  };
  vm.runInNewContext(fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load: entry => { plugin = entry.factory(name => name === 'react' ? React : { SettingsForm: 'NativeForm', SettingsFormModel: Form }); } } },
    URL, Date,
    fetch: async () => ({ ok: true, json: async () => ({ phase: 'connected', upstream: '127.0.0.1:7897', entry: '127.0.0.1:49210' }) }),
    setInterval: () => 1, clearInterval() {}, AbortController,
    AbortSignal: { timeout: ms => AbortSignal.timeout(ms), any: signals => AbortSignal.any(signals) },
    console, setTimeout: fn => setImmediate(fn)
  });

  let registeredTab = null, registeredDock = null, registeredCard = null;
  const cleanups = [];
  plugin.apply({
    configForms: { get: () => ({}), whileServed: (_ids, cb) => cb() },
    inject: (keys, cb) => {
      if (keys.includes('betterSidebar')) {
        cb({
          betterSidebar: {
            registerTab: tab => { registeredTab = tab; return () => {}; }
          }
        });
      }
    },
    slots: {
      inject: (_name, cb) => cb(),
      register: (options, render) => {
        if (options.name === 'conversation.composer.dock') registeredDock = render;
        if (options.name === 'plugins.bundle.config') registeredCard = render;
        return () => {};
      }
    },
    effect: cb => cleanups.push(cb())
  });

  assert.ok(registeredTab, 'BetterSidebar 选项卡应当成功注册');
  assert.equal(registeredTab.id, 'auto-proxy');
  assert.equal(registeredTab.title(), '自动代理');

  assert.ok(registeredDock, '底部环境胶囊应当成功注册');
  const dockNode = registeredDock({});
  assert.ok(dockNode, '底部胶囊组件应成功创建');

  assert.ok(registeredCard, '插件配置卡片应当成功注册');

  // 测试侧边栏组件渲染
  const sidebarComp = registeredTab.component();
  assert.ok(sidebarComp, '侧边栏组件应当成功渲染');

  for (const cleanup of cleanups.reverse()) cleanup?.();
});

test('前端默认开关、离线重试按钮、校验提示、防重复轮询与版本号一致', async () => {
  let plugin, fields;
  const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const values = { enabled: 'true', manualProxy: 'socks5://bad', interval: '' };
  const shellState = { writable: true, saving: false, dirty: true, invalid: true };
  let saved = 0, fetchCalls = 0, injectedEffectCalls = 0;
  class Form {
    constructor(_scope, definitions) { fields = definitions; }
    actions() { return { edit: (key, value) => { values[key] = value; }, save: () => { saved++; }, discard() {} }; }
    shell() { return { ...shellState }; }
    field(key) { return { text: values[key] }; }
    bind(read) { return { subscribe: () => () => {}, getSnapshot: read }; }
    dispose() {}
  }
  const collectedEffects = [];
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
    useState: value => [typeof value === 'function' ? value() : value, () => {}],
    useCallback: fn => fn,
    useEffect: fn => collectedEffects.push(fn)
  };
  let failPost = false;
  vm.runInNewContext(fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load: entry => { plugin = entry.factory(name => name === 'react' ? React : { SettingsForm: 'NativeForm', SettingsFormModel: Form }); } } },
    URL, Date,
    fetch: async (_path, options) => {
      fetchCalls++;
      if (failPost && options?.method === 'POST') return { ok: false, status: 503 };
      return { ok: true, json: async () => ({ phase: 'offline', entry: null, upstream: null, message: '未找到端口详情', warnings: ['辅助警告'] }) };
    },
    setInterval: () => 1, clearInterval() {}, AbortController,
    AbortSignal: { timeout: ms => AbortSignal.timeout(ms), any: signals => AbortSignal.any(signals) },
    console, setTimeout: () => 1, clearTimeout() {}
  });

  let registeredTab, registeredDock, registeredCard;
  const cleanups = [];
  plugin.apply({
    configForms: { get: () => ({}), whileServed: (_ids, cb) => cb() },
    inject: (keys, cb) => {
      if (keys.includes('betterSidebar')) {
        cb({
          betterSidebar: { registerTab: tab => { registeredTab = tab; return () => {}; } },
          effect: fn => { injectedEffectCalls++; cleanups.push(fn()); }
        });
      }
    },
    slots: {
      inject: (_name, cb) => cb(),
      register: (options, render) => {
        if (options.name === 'conversation.composer.dock') registeredDock = render;
        if (options.name === 'plugins.bundle.config') registeredCard = render;
        return () => {};
      }
    },
    effect: cb => cleanups.push(cb())
  });

  const walk = (node, list = []) => {
    if (!node || typeof node !== 'object') return list;
    list.push(node);
    for (const child of node.children || []) {
      if (Array.isArray(child)) child.forEach(item => walk(item, list));
      else walk(child, list);
    }
    return list;
  };

  try {
    // 1. enabled 字段默认值必须与后端 DEFAULTS.enabled === true 一致
    assert.equal(fields.find(f => f.field === 'enabled').format(undefined), 'true');
    assert.equal(injectedEffectCalls, 1, 'betterSidebar tab 清理应绑定到 injected.effect');

    // 2. Card 挂载时暂停 hub 自身轮询，不重复请求
    const cardEl = registeredCard({});
    cardEl.type(cardEl.props);
    const stopCardPoll = collectedEffects[0]();
    const stopCardSub = collectedEffects[1]();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fetchCalls, 1, '设置页与 hub 共享轮询，不应双倍发 GET 请求');

    // 3. SidebarPanel 离线时（entry=null）立即检测按钮必须可用，且展示 message/warnings/invalid 与正确版本号
    const sidebarEl = registeredTab.component();
    const sidebarTree = sidebarEl.type(sidebarEl.props);
    const nodes = walk(sidebarTree);
    const buttons = nodes.filter(n => n.type === 'button');
    const refreshBtn = buttons.find(b => b.children.includes('↻ 立即检测'));
    const saveBtn = buttons.find(b => b.children.includes('保存设置'));
    assert.equal(refreshBtn.props.disabled, false, '已启用但离线时，侧栏立即检测按钮不能被禁用');
    assert.equal(saveBtn.props.disabled, true, '表单无效时，侧栏保存按钮必须禁用');
    const allText = nodes.flatMap(n => (n.children || []).filter(c => typeof c === 'string')).join('\n');
    assert.ok(allText.includes('未找到端口详情'), '侧栏应展示 status.message');
    assert.ok(allText.includes('辅助警告'), '侧栏应展示 status.warnings');
    assert.ok(allText.includes('有效的本机 HTTP 代理地址'), '侧栏应展示表单校验错误');
    assert.ok(allText.includes(`v${manifest.version}`), '侧栏版本号应与 package.json 一致');

    // 4. 侧栏刷新失败不抛出未捕获 rejection
    failPost = true;
    refreshBtn.props.onClick();
    await new Promise(resolve => setImmediate(resolve));

    // 5. 底部胶囊在表单无效时禁止触发 toggleEnabled 保存
    const dockEl = registeredDock({});
    const dockTree = dockEl.type(dockEl.props);
    dockTree.props.onClick();
    assert.equal(saved, 0, '表单非法时点击底部胶囊不应强行保存');

    stopCardSub?.();
    stopCardPoll?.();
  } finally { for (const cleanup of cleanups.reverse()) cleanup?.(); }
});
