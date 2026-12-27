// Run with DSH's bundled Electron in Node mode. No host/profile files are changed.
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');

async function main() {
  const base = process.argv[2];
  if (!base) throw new Error('请传入安装目录 resources/app.asar/dsh/node_modules 的路径。');
  const rootFlag = process.argv.indexOf('--package-root');
  const pluginRoot = rootFlag < 0 ? path.resolve(__dirname, '..') : path.resolve(process.argv[rootFlag + 1]);
  const hostRequire = createRequire(path.join(base, '@deepseek-ai/dsh/package.json'));
  const hostImport = name => import(pathToFileURL(hostRequire.resolve(name)).href);
  const { Context } = await hostImport('@deepseek-ai/cordis');
  const { createRuntimeResolution, PluginPackages, evaluatePluginCompatibility } = await hostImport('@deepseek-ai/dsh-app-boot');
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'package.json'), 'utf8'));
  const { engines, ...peerOnly } = manifest;
  assert.equal(engines.dsh, manifest.peerDependencies['@deepseek-ai/dsh-http-proxy']);
  for (const info of [manifest, peerOnly]) {
    for (const version of ['0.2.1-rc.2', '0.2.1-rc.3', '0.2.1', '0.2.9', '0.3.0-rc.4', '0.3.0', '0.3.1-rc.1', '0.3.1', '0.4.0-rc.1', '0.4.0', '0.4.1'])
      assert.equal(evaluatePluginCompatibility(info, {}, version), undefined, version);
    for (const version of ['0.2.1-rc.1', '0.3.0-beta.1', '0.4.0-rc.0', '0.5.0-rc.1', '0.5.0'])
      assert.ok(evaluatePluginCompatibility(info, {}, version), version);
  }
  console.log('完整清单与仅 peer 版本边界通过');
  const resolution = await createRuntimeResolution({ installAnchor: path.join(base, '@deepseek-ai/dsh-desktop-host/package.json'), home: pluginRoot });
  const scope = new Context();
  await scope.plugin(PluginPackages, { resolution: { ...resolution, profileDir: pluginRoot } });
  console.log('使用 DSH 原生 PluginPackages 依赖解析（未添加自定义解析 hook）');
  const native = await hostImport('@deepseek-ai/dsh-http-proxy');
  const { ProxyController } = await import(pathToFileURL(path.join(pluginRoot, 'lib/controller.mjs')).href);
  const plugin = await import(pathToFileURL(path.join(pluginRoot, 'index.mjs')).href);
  const packageInfo = JSON.parse(fs.readFileSync(path.join(base, '@deepseek-ai/dsh/package.json'), 'utf8'));
  console.log('DSH', packageInfo.version, '插件模块和原生配置 schema 加载成功');
  assert.equal(plugin.Config({}).enabled.get(), true);
  if (process.argv.includes('--clean-proxy-env')) {
    for (const key of ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'no_proxy', 'NO_PROXY']) delete process.env[key];
    console.log('隔离测试进程：清空启动代理变量（不影响 DSH 或用户环境）');
  }
  const restoreBoot = await native.installProxyFromEnvironment({ get: key => process.env[key] === undefined ? undefined : { value: process.env[key] } }, () => {});
  const beforeRoute = native.proxyRouteFor(new URL('https://github.com/'));
  const beforeEnv = Object.fromEntries(['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'no_proxy', 'NO_PROXY'].map(key => [key, process.env[key]]));
  const controller = new ProxyController({ native });
  try {
    await controller.sync({ enabled: true }); await controller.pending;
    assert.equal(controller.snapshot().phase, 'connected', controller.snapshot().message);
    console.log('自动发现及验证', controller.snapshot().upstream, 'GitHub', controller.snapshot().githubStatus);
    assert.equal(native.proxyRouteFor(new URL('https://github.com/')).proxied, true);
    assert.equal(new URL(controller.snapshot().entry).hostname, '127.0.0.1');
    const response = await fetch('https://github.com/SuiSuiNian721/codex-connection-monitor', { signal: AbortSignal.timeout(20_000), headers: { 'user-agent': 'dsh-auto-proxy-host-check' } });
    assert.equal(response.status, 200); assert.match(await response.text(), /codex-connection-monitor/);
    console.log('Node 原生 fetch 通过代理访问 GitHub 项目网页：HTTP 200');
    assert.equal(native.proxyRouteFor(new URL('http://localhost:9999')).proxied, false);
    assert.equal(native.proxyRouteFor(new URL('http://127.0.0.2:9999')).proxied, false);
    console.log('回环直连策略通过');
    const overlay = native.proxyEnvironmentForChild();
    if (controller.snapshot().warnings.some(message => message.includes('DSH 启动时已有代理变量'))) {
      assert.equal(overlay.HTTPS_PROXY, beforeEnv.HTTPS_PROXY);
      console.log('已有启动代理变量时，子进程保留原策略，并显示限制提示');
    } else {
      assert.equal(overlay.HTTPS_PROXY, controller.snapshot().entry);
      console.log('DSH 新命令子进程可继承代理入口');
    }
    await controller.sync({ enabled: false });
    assert.equal(native.proxyRouteFor(new URL('https://github.com/')).proxied, beforeRoute.proxied);
    for (const [key, value] of Object.entries(beforeEnv)) assert.equal(process.env[key], value, key);
    console.log('关闭后原网络策略和环境变量已恢复');
    await scope.plugin(await hostImport('@deepseek-ai/dsh-client-connection'), {});
    await scope.plugin((await hostImport('@deepseek-ai/dsh-host-webserver')).default, { host: '127.0.0.1', port: 0 });
    const origin = scope.webServer.getOrigin();
    const authority = new URL(origin).host;
    const cookie = 'test=' + require('node:crypto').randomUUID();
    const owner = scope.connection.createPeer({ principal: { kind: 'owner' } });
    scope.connection.authentication.register({ authenticate: req => req.headers.cookie === cookie ? owner : undefined });
    const request = (method, headers, expected) => new Promise((resolve, reject) => {
      require('node:http').request(new URL('/plugins/auto-proxy/state', origin), {
        method, headers, agent: false, signal: AbortSignal.timeout(5000)
      }, res => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('error', reject);
        res.on('end', () => {
          try {
            assert.equal(res.statusCode, expected, `${method}: ${res.statusCode} != ${expected}`);
            if (expected !== 400) assert.equal(res.headers['cache-control'], 'no-store');
            if (expected === 405) assert.equal(res.headers.allow, 'GET, POST');
            resolve(expected < 300 ? JSON.parse(body) : undefined);
          } catch (error) { reject(error); }
        });
      }).on('error', reject).end();
    });
    assert.equal(typeof scope.connection.requestRejection, 'undefined');
    const removeLegacy = scope.webServer.register({ kind: 'exact', path: '/plugins/auto-proxy/state', handler: req => scope.connection.requestRejection(req) });
    try { await request('GET', { cookie }, 400); } finally { removeLegacy(); }
    console.log('旧 requestRejection 调用复现 HTTP 400');
    await scope.plugin(plugin, { enabled: true });
    const connected = async previous => {
      for (let i = 0; i < 80; i++) {
      await new Promise(resolve => setTimeout(resolve, 250));
      const state = await request('GET', { cookie }, 200);
      if (state.phase === 'connected' && state.checkedAt && state.checkedAt !== previous) return state;
      if (state.phase === 'error') throw new Error(state.message);
      }
      assert.fail('等待自动接入超时');
    };
    const state = await connected();
    assert.equal((await request('POST', { cookie, origin }, 202)).phase, 'checking');
    await connected(state.checkedAt);
    await request('DELETE', { cookie }, 405);
    console.log('真实 HTTP GET 200、POST 202、刷新完成、DELETE 405');
    for (const method of ['GET', 'POST']) {
      for (const [headers, expected] of [
        [{ host: authority }, 401],
        [{ host: authority, cookie: 'invalid=1' }, 401],
        [{ host: 'evil.example', cookie }, 403],
        [{ host: authority, cookie, origin: 'https://evil.example' }, 403],
        [{ host: authority, cookie, 'sec-fetch-site': 'cross-site' }, 403]
      ]) await request(method, headers, expected);
    }
    console.log('真实 Connection 鉴权通过：无 cookie/伪造 cookie 返回 401，恶意 Host/Origin/跨站返回 403（GET 与 POST）');
    await scope.fiber.dispose();
    assert.equal(native.proxyRouteFor(new URL('https://github.com/')).proxied, beforeRoute.proxied);
    for (const [key, value] of Object.entries(beforeEnv)) assert.equal(process.env[key], value, key);
    console.log('真实 Cordis 卸载恢复策略及环境成功');
    console.log('HOST_CHECK_PASS');
  } finally { await controller.dispose(); await restoreBoot(); await scope.fiber.dispose(); }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
