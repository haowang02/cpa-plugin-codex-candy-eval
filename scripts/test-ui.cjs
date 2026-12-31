const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const webFile = name => fs.readFileSync(path.join(__dirname, '../internal/plugin/web', name), 'utf8');
const elements = new Map();
const noticeTimers = new Map();
const browserStorage = new Map();
let storageBlocked = false;
let timerID = 0;
// Just enough of a node tree for keyed list rendering; nodes differ by markup, so a changed row is swapped whole.
const fakeNode = html => ({
  html, nodeName: html, parentNode: null,
  isEqualNode(other) { return other.html === html; },
  replaceWith(node) { const siblings = this.parentNode.childNodes; siblings[siblings.indexOf(this)] = node; node.parentNode = this.parentNode; this.parentNode = null; },
  get nextSibling() { const siblings = this.parentNode?.childNodes || []; return siblings[siblings.indexOf(this) + 1] ?? null; },
  get isConnected() { return !!this.parentNode; },
  remove() { if (this.parentNode) this.parentNode.childNodes.splice(this.parentNode.childNodes.indexOf(this), 1); this.parentNode = null; },
});
function element(id) {
  if (!elements.has(id)) elements.set(id, {
    value: '', innerHTML: '', hidden: true, dataset: {}, childNodes: [],
    get firstChild() { return this.childNodes[0] ?? null; },
    insertBefore(node, ref) { node.remove(); const i = this.childNodes.indexOf(ref); this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, node); node.parentNode = this; },
    setAttribute(name, value) { this[name] = value; }, querySelector(selector) { return element(id + ' ' + selector); }, listeners: {}, addEventListener(name, fn) { this.listeners[name] = fn; },
    contains() { return false; }, focus() {}, showModal() { this.open = true; },
  });
  return elements.get(id);
}
const context = vm.createContext({
  TextEncoder, TextDecoder, Uint8Array, atob, console, AbortController, AbortSignal, URL, URLSearchParams,
  location: { host: 'cpa.test', href: 'https://cpa.test/v0/resource/plugins/cpa-codex-candy-eval/ui' }, navigator: { userAgent: 'test-agent' },
  addEventListener() {},
  setTimeout(callback, delay) { const id = ++timerID; noticeTimers.set(id, { callback, delay }); return id; },
  clearTimeout(id) { noticeTimers.delete(id); },
  window: {},
  document: { compatMode: 'CSS1Compat', getElementById: element, querySelectorAll: () => [], createElement: () => ({ set innerHTML(html) { this.content = { firstElementChild: fakeNode(html) }; } }) },
  sessionStorage: { getItem: () => null },
  localStorage: {
    getItem(key) { if (storageBlocked) throw new Error('Storage unavailable'); return browserStorage.get(key) || null; },
    setItem(key, value) { if (storageBlocked) throw new Error('Storage unavailable'); browserStorage.set(key, value); },
  },
});
context.window.parent = context.window;
let source = ['vendor/markdown-it.min.js', 'vendor/markdown-it-cjk-friendly.min.js', 'vendor/texmath.js', 'vendor/temml.min.js', 'host.js', 'credentials.js', 'components.js', 'candy.js', 'siwc.js', 'fingerprint.js', 'audio.js', 'pelican.js', 'app.js']
  .map(file => webFile(file).split('// Events and initialization.')[0]).join('\n');
source = source.replace('/*PELICAN_VARIANTS*/[]', JSON.stringify([{id:'original',label:'原版',prompt:'p'},{id:'all-in-one',label:'多合一版',prompt:'q'}]));
vm.runInContext(source, context);
const run = code => vm.runInContext(code, context);
const plain = value => JSON.parse(JSON.stringify(value));
const filter = change => run(`Object.assign(credentialFilter, ${JSON.stringify(change)})`);
const visible = () => plain(run(`visibleCredentials().map(a => a.id)`));

(async () => {
  let finishAPI;
  context.fetch = () => new Promise(resolve => { finishAPI = resolve; });
  run(`key='old-login'`);
  const previousLogin = run(`api('/test')`);
  run(`key='new-login'`);
  finishAPI({status:401,ok:false,text:async () => '{"error":"Expired login"}'});
  await assert.rejects(previousLogin, error => !(error instanceof run(`AuthError`)) && error.status === 401, 'a stale key must not sign out a newer login');
  delete context.fetch;

  const panelRecord = (version, scope, state) => {
    const secret = Buffer.from('cli-proxy-api-webui::secure-storage|' + scope);
    const data = Buffer.from(JSON.stringify({ state }));
    return `enc::v${version}::` + data.map((byte, i) => byte ^ secret[i % secret.length]).toString('base64');
  };
  for (const [panel, version, scope] of [
    ['CPAMC v1', 1, 'cpa.test|test-agent'],
    ['CPAMC v2', 2, 'cpa.test'],
    ['CPAMP v2', 2, 'v2|cpa.test'],
  ]) {
    const managementKey = ' 面板-key-' + 'x'.repeat(64);
    browserStorage.set('cli-proxy-auth', panelRecord(version, scope, { managementKey }));
    assert.equal(run(`initialKey()`), managementKey.trim(), `${panel} saved login must be reused`);
    browserStorage.set('cli-proxy-theme', panelRecord(version, scope, { theme: 'dark' }));
    assert.equal(run(`panelValue('cli-proxy-theme').state.theme`), 'dark', `${panel} theme uses the same storage format`);
  }
  browserStorage.set('cli-proxy-auth', JSON.stringify({ state: { managementKey: ' plain-key ' } }));
  assert.equal(run(`initialKey()`), 'plain-key');
  for (const invalid of ['not JSON', 'enc::v2::!', 'enc::v2::e30=', JSON.stringify({ state: { managementKey: 123 } })]) {
    browserStorage.set('cli-proxy-auth', invalid);
    assert.equal(run(`initialKey()`), '', 'unreadable panel logins must fall back to manual login');
  }
  storageBlocked = true;
  assert.equal(run(`initialKey()`), '', 'blocked storage must not prevent manual login');
  storageBlocked = false;
  browserStorage.delete('cli-proxy-auth');
  browserStorage.delete('cli-proxy-theme');
  assert.equal(run(`initialKey()`), '');

  // CPAMP v2 Plugin Host Bridge v1
  let bridgeCalls = [], refreshCalls = [], bridgeGen = 1;
  const bridgeHost = {
    version: 1,
    getBridgeContext(caller) {
      assert.equal(caller, context.window);
      return { version: 1, mode: 'full-web', pluginRouteBase: run(`BASE`), runtimeGeneration: bridgeGen };
    },
    async request(caller, req) {
      assert.equal(caller, context.window);
      bridgeCalls.push(req);
      if (bridgeCalls.length === 1) return { ok: false, status: 409, body: '{"code":"plugin_generation_mismatch"}', errorCode: 'plugin_generation_mismatch' };
      return { ok: true, status: 200, body: '{"credentials":[],"models":["gpt-6.3-astra"]}', errorCode: null };
    },
    async refreshBridge(caller, options) {
      assert.equal(caller, context.window);
      refreshCalls.push(options);
      bridgeGen = 2;
      return { status: 'updated', bridge: { pluginRouteBase: run(`BASE`), runtimeGeneration: 2 } };
    },
  };
  context.window.parent = { __CPAMP_PLUGIN_HOST__: bridgeHost };
  assert.equal(run(`key = initialKey()`), null, 'CPAMP host bridge uses parent auth without a management key');
  const bridged = plain(await run(`api(BASE + '/state')`));
  assert.deepEqual(bridged.models, ['gpt-6.3-astra']);
  assert.equal(bridgeCalls.length, 2, 'GET 409 generation mismatch refreshes bridge and retries once');
  assert.equal(bridgeCalls[0].target, 'route');
  assert.equal(bridgeCalls[0].headers, undefined);
  assert.deepEqual(plain(refreshCalls), [{ observedGeneration: 1 }]);
  await run(`api(BASE + '/credentials', { method: 'PATCH', body: { id: 'a.json', disabled: true } })`);
  assert.deepEqual(plain(bridgeCalls[2].headers), { 'Content-Type': 'application/json' });
  assert.equal(bridgeCalls[2].body, '{"id":"a.json","disabled":true}');
  bridgeHost.request = async () => ({ ok: false, status: 409, body: '{"code":"plugin_generation_mismatch","message":"插件已重启，请重试"}', errorCode: 'plugin_generation_mismatch' });
  await assert.rejects(run(`api(BASE + '/credentials', { method: 'PATCH', body: { id: 'a.json', disabled: true } })`), /插件已重启/);
  bridgeHost.request = async () => { throw Object.assign(new Error('Unauthorized'), { code: 'unauthorized_caller' }); };
  await assert.rejects(run(`api(BASE + '/state')`), error => error instanceof run(`AuthError`) && /面板登录已过期/.test(error.message));
  bridgeHost.getBridgeContext = () => null;
  await assert.rejects(run(`api(BASE + '/state')`), error => error instanceof run(`AuthError`) && /面板登录已过期/.test(error.message), 'a revoked bridge must not fall back to unauthenticated fetch');
  bridgeHost.getBridgeContext = () => ({ version: 1, mode: 'panel-lite', pluginRouteBase: null });
  assert.equal(run(`cpampBridge()`), null, 'a bridge without pluginRouteBase falls back to direct requests');
  context.window.parent = context.window;

  // OMC host session
  const nativeURL = context.location.href;
  context.location.href = 'https://cpa.test/console/api/v1/plugin-host/v0/resource/plugins/cpa-codex-candy-eval/ui';
  browserStorage.set('cli-proxy-auth', JSON.stringify({ state: { managementKey: 'stale-panel-key' } }));
  context.sessionStorage = { getItem: () => 'stale-plugin-key' };
  assert.equal(run(`key = initialKey()`), null, 'OMC uses its session even when saved CPA logins exist');
  const requests = [];
  context.fetch = async (url, init) => { requests.push({url, ...init}); return {ok:true, status:200, text:async () => '{}'}; };
  await run(`api(BASE + '/state')`);
  assert.equal(requests[0].headers.Authorization, undefined, 'OMC management requests must not send an explicit key');
  context.fetch = async () => ({ok:false, status:401, text:async () => '{}'});
  await assert.rejects(run(`api(BASE + '/state')`), /面板登录已过期/);
  run(`showLogin('Expired')`);
  assert.equal(element('login-form').hidden, true, 'an expired host session must not prompt for a management key');
  delete context.fetch;
  context.location.href = nativeURL;
  context.sessionStorage = { getItem: () => null };
  browserStorage.delete('cli-proxy-auth');
  run(`key = initialKey()`);

  const themeRoot = (dataset = {}, values = {}) => {
    const props = new Map(Object.entries(values));
    return { dataset, style: { getPropertyValue: key => props.get(key) || '', setProperty: (key, value) => props.set(key, value), removeProperty: key => props.delete(key) },
      hasAttribute(name) { return name === 'data-cpamp-plugin-host' && this.cpamp; },
      ownerDocument: { defaultView: { getComputedStyle: element => element.style }, fonts: new Set() } };
  };
  const root = themeRoot(), shell = themeRoot({theme:'light'});
  const omc = themeRoot({theme:'paper', themeMode:'light'}, {'--bg':'#fff', '--fg':'#222', '--font-ui':'Custom Sans'});
  const font = {}; omc.ownerDocument.fonts.add(font);
  const top = { document: {documentElement:omc} }; top.parent = top;
  const media = { matches:false, addEventListener() {} };
  let syncTheme;
  const theming = vm.createContext({ ...context,
    window: { parent: { document: {documentElement:shell}, parent:top } },
    document: {documentElement:root, fonts:new Set()}, matchMedia: () => media,
    MutationObserver: class { constructor(callback) { syncTheme = callback; } observe() {} },
  });
  vm.runInContext(webFile('host.js') + '\nfollowPanelTheme();', theming);
  assert.equal(root.dataset.host, 'omc', 'the theme shell must not hide the outer OMC palette');
  assert(theming.document.fonts.has(font), 'custom font faces must be available in the plugin document');
  omc.dataset.themeMode = 'dark'; omc.style.setProperty('--bg', '#111'); omc.style.setProperty('--font-ui', 'Other Sans'); syncTheme();
  assert.equal(root.dataset.theme, 'dark', 'OMC mode takes precedence over a stale intermediate shell');
  assert.equal(root.style.getPropertyValue('--omc-bg'), '#111');
  assert.equal(root.style.getPropertyValue('--omc-font-ui'), 'Other Sans');
  delete omc.dataset.themeMode; root.cpamp = true; shell.dataset.theme = 'dark'; syncTheme();
  assert.equal(root.dataset.host, 'cpamp');
  assert.equal(root.dataset.theme, 'dark');
  assert.equal(root.style.getPropertyValue('--omc-bg'), '', 'detached OMC tokens must not leak into other panels');
  root.cpamp = false; delete shell.dataset.theme;
  browserStorage.set('cli-proxy-theme', panelRecord(2, 'cpa.test', {theme:'light'})); syncTheme();
  assert.equal(root.dataset.host, 'cpamc');
  assert.equal(root.dataset.theme, 'light', 'CPAMC retains its paper theme');
  browserStorage.delete('cli-proxy-theme'); media.matches = true; syncTheme();
  assert.equal(root.dataset.theme, 'dark', 'standalone pages follow the system when no panel theme exists');
  theming.window = { get parent() { throw new Error('Cross-origin frame'); } };
  assert.doesNotThrow(() => vm.runInContext('followPanelTheme()', theming));

  const configuredView = run(`credentialView({id:'c',source:'ai_providers',provider:'claude',provider_name:'DeepSeek',name:'synthe…-key',base_url:'https://api.example.test/anthropic'}, false)`);
  assert(configuredView.includes('<span class="name">api.example.test/anthropic</span>'));
  assert(configuredView.includes('<div class="api-key name mono">synthe…-key</div>'));
  assert(configuredView.includes('<span>DeepSeek</span>'));
  assert(run(`credentialView({id:'c',source:'ai_providers',provider:'gemini',name:'k'}, false)`).includes('默认地址'));
  run(`credentials = [{id:'a',source:'ai_providers',provider:'openai-compatible-demo'},{id:'b',source:'ai_providers',provider:'openai-compatibility'}]; renderCredentialFilters()`);
  assert.equal(element('candy-credential-type').innerHTML.match(/value="ai_providers:openai-compatibility"/g).length, 1, 'OpenAI-compatible providers share one type');
  filter({type:'ai_providers:openai-compatibility'});
  assert.equal(visible().length, 2);
  filter({type:'auth_files:codex'});
  run(`credentials = []`);

  run(`initializeCandy(); availableModels = ['prefix/model','gpt-5.6-sol','claude-sonnet','gpt-6.3-astra']; fillModels()`);
  assert.equal(element('candy-model').value, 'gpt-6.3-astra');
  assert.equal(element('candy-effort').value, 'low');
  assert.equal(element('candy-model').innerHTML, '<option value="gpt-6.3-astra">gpt-6.3-astra</option><option value="gpt-5.6-sol">gpt-5.6-sol</option><option value="claude-sonnet">claude-sonnet</option><option value="prefix/model">prefix/model</option>');
  assert.equal(element('fingerprint-model').innerHTML, element('candy-model').innerHTML);
  const sortedModels = ['gpt-6.1-astra','gpt-6.1-sol','gpt-6.1-terra','gpt-6.1-luna','gpt-6-astra','gpt-6-sol','gpt-6-terra','gpt-6-luna','gpt-5.6-sol','codex-auto-review(high)','codex-auto-review','claude-sonnet-4.6','claude-opus-4.6','claude-opus-4.5','gemini-pro','qwen'];
  assert.deepEqual(plain(run(`${JSON.stringify([...sortedModels].reverse())}.sort(compareModels)`)), sortedModels);
  assert.deepEqual(plain(run(`['gpt-6.9-sol','gpt-6.10-sol','gpt-7-sol'].sort(compareModels)`)), ['gpt-7-sol','gpt-6.10-sol','gpt-6.9-sol']);
  assert.deepEqual(plain(run(`['gpt-6-luna','vendor/gpt-6.1-sol','gpt-6-astra','vendor/claude-sonnet','other'].sort(compareModels)`)), ['vendor/gpt-6.1-sol','gpt-6-astra','gpt-6-luna','vendor/claude-sonnet','other']);
  element('candy-model').value = '';
  run(`savePreference('candy-model', 'gpt-5.6-sol'); savePreference('candy-effort', 'high'); fillModels(); initializeCandy()`);
  assert.equal(element('candy-model').value, 'gpt-5.6-sol', 'saved selections survive the new default');
  assert.equal(element('candy-effort').value, 'high');
  run(`savePreference('candy-effort', 7); initializeCandy()`);
  assert.equal(element('candy-effort').value, 'low', 'saved values of the wrong type fall back');
  assert.equal(run(`availableCredential({running:{test:'fingerprint'}})`), false);
  assert.equal(run(`fmtPercent(0.12345)`), '12.3%');
  assert.equal(run(`fingerprintConcurrency()`), 3);
  element('fingerprint-concurrency').value = '10';
  assert.equal(run(`fingerprintConcurrency()`), 3, 'concurrency is capped at the request count');
  assert(run(`fingerprintOutcome({status:'partial',attribution:{prediction:'gpt-test',prediction_name:'<script>',family_prediction_name:'GPT',used_outputs:2}})`).includes('&lt;script&gt;'));
  assert(run(`fingerprintOutcome({status:'cancelled'})`).includes('测试已停止'));
  assert(!run(`fingerprintOutcome({status:'failed',error:'<error>'})`).includes('&lt;error&gt;'), 'raw failures belong in the detail dialog, not the result table');
  assert(run(`fingerprintOutcome({status:'completed',attribution:{prediction:'gpt-test',prediction_name:'gpt-test',family_prediction_name:'GPT',used_outputs:3,probability:0.834}})`).includes('83.4%'));
  assert.equal(run(`fingerprintComparison({status:'completed',model:'openai/GPT-6.1-sol',model_match:true,attribution:{prediction:'gpt-6-astra'}}).tone`), 'ok', 'use the comparison saved with the detection');
  assert.equal(run(`fingerprintComparison({status:'completed',model:'deepseek-flash',model_match:false,attribution:{prediction:'deepseek-v4.1-flash-1017'}}).tone`), 'warn');
  assert.equal(run(`fingerprintComparison({status:'cancelled',model:'gpt-test',attribution:{prediction:'gpt-test'}}).tone`), 'neutral');
  const notModel = run(`fingerprintOutcome({status:'completed',model:'gpt-test',attribution:{decision:'not_model',prediction:'',probability:null,used_outputs:3}})`);
  assert(notModel.includes('不像语言模型回答') && !notModel.includes('fingerprint-probability'));
  const partial = run(`fingerprintResultHTML({status:'partial',model:'gpt-6.1-sol',attribution:{decision:'partial',prediction:'gpt-6-astra',prediction_name:'gpt-6-astra/6.1-sol',probability:null,family_prediction_name:'GPT',used_outputs:2,results:[{model:'gpt-6-astra',display_name:'gpt-6-astra/6.1-sol',probability:null,score:2.1}]}})`);
  assert(partial.includes('不计算归因概率') && !partial.includes('NaN'));
  const replayed = run(`fingerprintResultHTML({status:'completed',model:'claude-opus-5.6',model_match:true,attribution:{prediction:'claude-opus-5.6',prediction_name:'claude-opus-5.6',probability:null,family_prediction_name:'Claude',used_outputs:3,replay:{references:[{sample:1,model:'claude-opus-5.6',edits:0}],pairs:[{a:1,b:2,edits:2}]},results:[{model:'claude-opus-5.6',display_name:'claude-opus-5.6',probability:null,score:2.1}]}})`);
  assert(replayed.includes('检测到重复序列') && replayed.includes('完全重复的序列') && replayed.includes('claude-opus-5.6'));
  run(`refreshing = true; renderPageActions()`);
  assert.equal(element('refresh').disabled, true);
  assert.equal(element('refresh')['aria-busy'], true);
  run(`refreshing = false; renderPageActions()`);
  assert.equal(element('refresh').disabled, false);
  run(`var detailPaths = []; api = async (path) => { detailPaths.push(path); return {id:'failed',time:'2026-09-28T00:00:00Z',status:'failed',model:'<model>',error:'<request failed>',duration_ms:0}; }`);
  await run(`openResultDetail('fingerprint', 'cred/1', 'failed', showFingerprintDetail)`);
  assert.equal(element('fingerprint-detail').open, true);
  assert.deepEqual(plain(run(`detailPaths`)), [run(`BASE`) + '/fingerprint/record?credential_id=cred%2F1&id=failed'], 'details load on demand');
  assert.equal(element('fingerprint-detail-body').innerHTML.match(/&lt;request failed&gt;/g).length, 1);
  assert(!element('fingerprint-detail-body').innerHTML.includes('<model>'));
  assert(run(`renderFingerprintRow({id:'progress',name:'Test',source:'auth_files',provider:'codex',running:{test:'fingerprint',model:'gpt-test',done:2,total:3},fingerprints:[]})`).includes('2/3'));
  const historyRecord = {id:'record',time:'2026-09-28T00:00:00Z',model:'<model>',effort:'low',status:'correct',answer:'21',duration_ms:1200,input_tokens:1234,output_tokens:567,reasoning_tokens:89,attribution:{prediction:'<model>',prediction_name:'<model>',probability:0.9}};
  const answer = run(`answerHTML({answer:String.raw\`**答案：**21 <img src=x onerror=alert(1)> [a](javascript:alert(1)) ![b](https://example.com/b.png) \\(r\\le8\\) \\(\\href{javascript:alert(1)}{x}\\)\`})`);
  assert(answer.includes('<strong>答案：</strong>21 &lt;img') && answer.includes('<math') && !/<(img|a)\b|\shref=/.test(answer), 'answers render Markdown and TeX, never HTML, links or images');
  const frame = run(`pelicanFrame('<script>top.location = "x"</script>')`);
  assert(frame.startsWith('<iframe sandbox="allow-scripts" srcdoc="&lt;script&gt;top.location = &quot;x&quot;'), 'model pages run in an opaque origin, inside their srcdoc');
  assert(run(`pelicanHistory({id:'cred'}, {id:'drawn',time:'2026-09-28T00:00:00Z',model:'m',variant:'all-in-one',status:'failed',error:'e'})`).includes('aria-label="版本 多合一版"'), 'pelican records show their variant');
  const fingerprintRecord = {...historyRecord,id:'fingerprint',status:'completed'};
  const historyCredential = {id:'history',name:'Test',source:'auth_files',provider:'codex',candies:[historyRecord,{...historyRecord,id:'second'}],fingerprints:[fingerprintRecord,{...fingerprintRecord,id:'second'}],pelicans:[]};
  run(`candyExpanded.add('history'); fingerprintExpanded.add('history')`);
  for (const renderer of ['renderCandyRow','renderFingerprintRow']) {
    const markup = run(`${renderer}(${JSON.stringify(historyCredential)})`);
    assert.equal((markup.match(/<article class="history-card">/g) || []).length, 2);
    assert(markup.includes('aria-label="推理 Token 89"') && !markup.includes('<model>'));
    assert(run(`${renderer}(${JSON.stringify({...historyCredential,siwc:[],audios:[],candies:[],fingerprints:[]})})`).includes('暂无记录'));
  }
  const historyMarkup = (r) => run(`historyCard(${JSON.stringify(r)}, '')`);
  assert(historyMarkup({duration_ms:1200,input_tokens:null}).includes('输入 Token —'));
  const zeroCard = historyMarkup({duration_ms:0,input_tokens:0,output_tokens:0,reasoning_tokens:0});
  assert(zeroCard.includes('输入 Token 0') && !zeroCard.includes('推理 Token') && !zeroCard.includes('重试'));
  assert(historyMarkup({duration_ms:0,attempts:3}).includes('aria-label="重试 2 次"'));
  const audioRow = run(`audioExpanded.add('audio'); renderAudioRow({id:'audio',name:'Test',source:'auth_files',provider:'codex',audios:[{...${JSON.stringify(historyRecord)},status:'unheard',answer:'<b>'},{...${JSON.stringify(historyRecord)},status:'unsupported',answer:''}]})`);
  assert(audioRow.includes('没听到') && audioRow.includes('&lt;b&gt;') && (audioRow.match(/不支持音频/g) || []).length === 2, 'the row shows the latest result, its history every one');
  const stopping = run(`renderFingerprintRow(${JSON.stringify({...historyCredential,running:{test:'fingerprint',cancelling:true,model:'test',done:2,total:3}})})`);
  assert(stopping.includes('正在停止') && /data-fingerprint-cancel="history"[^>]*disabled/.test(stopping));
  assert(!run(`renderCandyRow(${JSON.stringify({...historyCredential,id:'skipped',candies:[{...historyRecord,status:'skipped'}]})})`).includes('输入 Token'));
  run(`switchTab('fingerprint')`);
  assert.equal(element('candy-panel').hidden, true);
  run(`switchTab('candy')`);
  run(`credentials = ${JSON.stringify([
    {id:'free',source:'auth_files',provider:'codex',plan_type:'free'},
    {id:'premium',source:'auth_files',provider:'codex',plan_type:'self_serve_business_prolite'},
    {id:'plus',source:'auth_files',provider:'codex',plan_type:' PLUS '},
    {id:'pro',source:'auth_files',provider:'codex',plan_type:'pro'},
    {id:'lite',source:'auth_files',provider:'codex',plan_type:'prolite'},
    {id:'max',source:'auth_files',provider:'codex',plan_type:'promax'},
    {id:'team',source:'auth_files',provider:'codex',plan_type:'team'},
    {id:'go',source:'auth_files',provider:'codex',plan_type:'go'},
    {id:'k12',source:'auth_files',provider:'codex',plan_type:'k12'},
    {id:'codex:apikey:1',source:'ai_providers',provider:'codex'},
  ])}`);
  filter({type:'all'});
  run(`renderCredentialFilters()`);
  assert.deepEqual([...element('candy-credential-plan').innerHTML.matchAll(/value="([^"]*)"/g)].map(m => m[1]), ['all','Pro ALL','Pro 500','Pro 200','Pro 100','Plus','Go','Business Premium','Business','Free','k12']);
  assert.equal(element('candy-plan-filter').hidden, false);
  assert.deepEqual(visible(), ['max','pro','lite','plus','go','premium','team','free','k12','codex:apikey:1']);
  filter({plan:'Pro 200'});
  assert.deepEqual(visible(), ['pro']);
  filter({plan:'Pro ALL'});
  assert.deepEqual(visible(), ['max','pro','lite']);
  run(`credentials = credentials.filter(a => a.id !== 'pro' && a.id !== 'max')`);
  assert(!run(`planChoices('all')`).includes('Pro ALL'), 'a single Pro plan needs no group');
  filter({type:'ai_providers:codex', plan:'all'});
  run(`renderCredentialFilters()`);
  assert.equal(element('candy-plan-filter').hidden, true, 'lists without Codex files have no plan filter');
  filter({type:'all'});
  const view = (id) => run(`credentialView(credentials.find(a => a.id === '${id}'), false)`);
  assert(view('lite').includes('plan-premium') && !view('k12').includes('plan-') && !view('codex:apikey:1').includes('plan-'));
  assert(view('codex:apikey:1').includes('<span>P0</span>'), 'priority defaults to 0');
  const cooling = {id:'cooling',source:'auth_files',provider:'codex',plan_type:'promax',unavailable:true,status_message:'quota exhausted',next_retry_after:'2026-10-01T08:00:00Z'};
  const coolingView = run(`credentialView(${JSON.stringify(cooling)}, false)`);
  assert(coolingView.includes('<span class="tag plan-elite"><span>Pro 500'));
  assert(/class="tag warn" data-tip="quota exhausted\n预计 \d\d-\d\d \d\d:\d\d 恢复"><span>不可用/.test(coolingView));
  assert.equal(run(`availableCredential(${JSON.stringify(cooling)})`), false, 'unavailable credentials cannot be tested');
  const enableSwitchInput = (a) => run(`credentialSwitch(${JSON.stringify(a)}, "disabled")`).match(/<input[^>]*>/)[0];
  assert.match(enableSwitchInput({id:'on',source:'auth_files',provider:'codex'}), /checked(?! disabled)/);
  assert.doesNotMatch(enableSwitchInput({id:'off',source:'auth_files',provider:'codex',disabled:true}), /checked|\sdisabled(?=[ >])/, 'disabled files must be re-enabled');
  assert.match(enableSwitchInput({id:'busy',source:'auth_files',provider:'codex',running:{test:'fingerprint'}}), /\sdisabled(?=[ >])/);
  assert.equal(run(`unavailableReason({status_message:'{"error":{"message":"The usage limit has been reached"}}'})`), 'The usage limit has been reached', 'upstream JSON errors show only their message');
  assert.match(enableSwitchInput({id:'claude:apikey:1',source:'ai_providers',provider:'claude'}), /\sdisabled(?=[ >])/, 'config API keys are managed in CPA');
  assert.match(enableSwitchInput({id:'openai-compatibility:demo:1',source:'ai_providers',provider:'openai-compatible-demo'}), /\sdisabled(?=[ >])/);
  for (const [renderer, rows, expanded] of [['renderCandyRow','candy-rows','candyExpanded'], ['renderFingerprintRow','fingerprint-rows','fingerprintExpanded']]) {
    assert(run(`${renderer}({...credentials[0], siwc:[],audios:[],candies:[], fingerprints:[], pelicans:[]})`).includes('data-credential="free" data-credential-field="disabled"'));
    if (rows === 'fingerprint-rows') run(`initializeFingerprint()`);
    element(rows).listeners.click({target:{closest: (selector) => selector === 'label' ? {} : selector === '[data-row]' ? {dataset:{row:'free'}} : null}});
    assert.equal(run(`${expanded}.has('free')`), false, 'row controls must not expand history');
  }
  filter({type:'auth_files:codex'});
  run(`credentials = [
    {id:'codex',source:'auth_files',provider:'codex'},
    {id:'claude',source:'ai_providers',provider:'claude'},
    {id:'config',source:'ai_providers',provider:'codex'}
  ].map(a => ({...a, siwc:[],audios:[],candies:[], fingerprints:[], pelicans:[]})); renderCredentialFilters(); candySelected.add('claude'); candySelected.add('codex')`);
  assert(element('candy-credential-type').innerHTML.startsWith('<option value="all">全部凭证'));
  assert.equal(element('candy-credential-type').value, 'auth_files:codex');
  assert.deepEqual(plain(run(`selectedCredentials(candySelected).map(a => a.id)`)), ['codex']);
  filter({type:'all'});
  assert.deepEqual(visible(), ['codex', 'claude', 'config']);
  run(`fingerprintSelected.add('codex'); setCredentialFilter({type:'ai_providers:codex', enabledOnly:true})`);
  assert.deepEqual(visible(), ['config']);
  for (const test of ['candy', 'fingerprint', 'pelican']) {
    assert.equal(element(test + '-credential-type').value, 'ai_providers:codex', 'every tab shows the shared filter');
    assert.equal(element(test + '-enabled-only').checked, true);
  }
  assert.equal(run(`candySelected.size + fingerprintSelected.size`), 0, 'a filter change clears every selection');
  assert.equal(run(`preference('credential-filter.type', '')`), 'ai_providers:codex');
  run(`var listedCredentials = credentials; credentials = []; renderCredentialFilters()`);
  assert.equal(element('fingerprint-credential-type').value, 'ai_providers:codex', 'a chosen type stays listed before credentials load');
  run(`credentials = listedCredentials; setCredentialFilter({type:'auth_files:codex', enabledOnly:false})`);
  const filterCredentials = [
    {id:'enabled',source:'auth_files',provider:'codex',plan_type:'plus'},
    {id:'disabled',source:'auth_files',provider:'codex',plan_type:'plus',disabled:true},
    {id:'cooling',source:'auth_files',provider:'codex',plan_type:'plus',unavailable:true},
    {id:'other-plan',source:'auth_files',provider:'codex',plan_type:'free'},
    {id:'provider',source:'ai_providers',provider:'codex'},
  ];
  run(`var unfilteredCredentials = credentials; credentials = ${JSON.stringify(filterCredentials)}`);
  filter({type:'all'});
  assert.equal(visible().length, 5);
  filter({enabledOnly:true});
  assert.deepEqual(visible(), ['enabled','cooling','other-plan','provider']);
  filter({type:'auth_files:codex', plan:'Plus'});
  assert.deepEqual(visible(), ['enabled','cooling'], 'enabled filter combines with type and plan without hiding cooldowns');
  filter({enabledOnly:false});
  assert.deepEqual(visible(), ['enabled','disabled','cooling']);
  filter({plan:'all'});
  run(`credentials = unfilteredCredentials`);
  filter({type:'all'});
  run(`candySelected.clear(); candySelected.add('codex'); credentials[0].running = {test:'candy',done:0,total:1}`);
  assert.deepEqual(plain(run(`batchCredentials(candySelected)`)), []);
  run(`renderSelection('candy', candySelected, '测试')`);
  assert.equal(element('candy-run-batch').disabled, true);
  assert(element('candy-run-batch').innerHTML.includes('测试所选 (0)'));
  assert.equal(element('candy-select-all').checked, false);
  run(`candySelected.clear()`);
  assert.deepEqual(plain(run(`batchCredentials(candySelected).map(a => a.id)`)), ['claude', 'config']);
  const priorCredentials = run(`credentials`);
  run(`credentials = [
    {id:'on',provider:'codex',source:'auth_files',siwc_bound:true,use_siwc:true,siwc:[]},
    {id:'off',provider:'codex',source:'auth_files',siwc_bound:true,use_siwc:false,siwc:[]},
    {id:'unbound',provider:'codex',source:'auth_files',siwc_bound:false,use_siwc:true,siwc:[]},
    {id:'other',provider:'claude',source:'auth_files',siwc_bound:true,use_siwc:true,siwc:[]}
  ]; credentialFilter.siwcPlan = 'all'`);
  filter({type:'auth_files:claude',plan:'Business',enabledOnly:false});
  assert.deepEqual(plain(run(`visibleCredentials('siwc').map(a => a.id)`)), ['on','off','unbound'], 'SIWC lists all Codex auth files independently of the other tab filters');
  assert.deepEqual(plain(run(`batchCredentials(siwcSelected, 'siwc').map(a => a.id)`)), ['on']);
  assert.match(run(`runBlocker('siwc', credentials[1])`), /使用 SIWC/);
  run(`renderCredentialFilters()`);
  assert.equal(element('siwc-type-filter').hidden, true);
  assert.equal(element('candy-type-filter').hidden, false);
  assert.match(run(`renderSIWCRow(credentials[1])`), /data-credential="off" data-credential-field="use_siwc"/);
  assert.match(run(`renderSIWCRow(credentials[1])`), /data-credential="off" data-credential-field="disabled"/);
  assert.match(run(`renderSIWCRow(credentials[2])`), /需先绑定 SIWC/);
  assert.match(run(`credentialSwitch(credentials[2], "use_siwc")`), /\sdisabled(?=[ >])/);
  const savedRender = run(`render`);
  run(`render = () => {}; var switchWrites = []; api = async (path, options) => switchWrites.push({path,...options})`);
  element('app').hidden = true;
  await run(`setCredentialField('off', 'use_siwc', true)`);
  assert.equal(run(`credentials[1].use_siwc`), true);
  assert.deepEqual(plain(run(`switchWrites[0]`)), {path:run(`BASE`) + '/credentials',method:'PATCH',body:{id:'off',use_siwc:true}});
  run(`api = async () => { throw new Error('Save failed'); }`);
  await run(`setCredentialField('off', 'use_siwc', false)`);
  assert.equal(run(`credentials[1].use_siwc`), true, 'a failed switch must retain the persisted value');
  run(`credentials[1].running = {test:'siwc'}; switchWrites = []; api = async () => switchWrites.push(1)`);
  await run(`setCredentialField('off', 'use_siwc', false)`);
  assert.equal(run(`switchWrites.length`), 0, 'cannot switch a credential while testing');
  await run(`setCredentialField('unbound', 'use_siwc', false)`);
  assert.equal(run(`switchWrites.length`), 0, 'cannot switch an unbound credential');
  context.savedRender = savedRender; context.priorCredentials = priorCredentials;
  run(`render = savedRender; credentials = priorCredentials`);
  filter({type:'all',plan:'all'});

  run(`setNotice('flash', 'Read failed')`);
  assert.equal(element('flash').hidden, false);
  assert.equal(element('flash').role, 'alert');
  run(`hideNotice('flash'); setNotice('flash', 'Read failed')`);
  assert.equal(element('flash').hidden, true, 'polling must not reopen a dismissed notice');
  run(`setNotice('flash', 'Different error')`);
  [...noticeTimers.values()][0].callback();
  run(`setNotice('flash', 'Different error')`);
  assert.equal(element('flash').hidden, true, 'nor an expired one');
  run(`setNotice('flash', ''); setNotice('flash', 'Different error')`);
  assert.equal(element('flash').hidden, false);
  run(`setNotice('flash', 'Started', 'info')`);
  assert.equal(element('flash').role, 'status');

  const validState = {credentials:[{id:'valid-state',name:'Test',source:'auth_files',provider:'codex',siwc:[],audios:[],candies:[],fingerprints:[],pelicans:[]}],models:['test-model'],catalog_error:'',storage_error:''};
  run(`credentials = []; api = async () => (${JSON.stringify({...validState, models:null, catalog_error:'读取模型列表失败'})})`);
  await run(`load()`);
  assert.equal(run(`credentials[0].id`), 'valid-state', 'a catalog failure should still allow viewing history');
  assert.equal(element('catalog-error').hidden, false);
  run(`api = async () => (${JSON.stringify(validState)})`);
  await run(`load()`);
  assert.equal(element('catalog-error').hidden, true);
  assert.deepEqual(plain(run(`availableModels`)), ['test-model']);
  for (const invalid of [{credentials:null},{credentials:[null]},{credentials:[{id:'broken',candies:null,fingerprints:[],pelicans:[]}]},{credentials:[{...validState.credentials[0],candies:[null]}]}]) {
    run(`api = async () => (${JSON.stringify(invalid)})`);
    await run(`load()`);
    assert.equal(run(`credentials[0].id`), 'valid-state', 'invalid responses must not replace the last valid state');
    assert.equal(element('load-error').hidden, false);
    assert.equal(element('refresh')['aria-busy'], false);
    assert(run(`pollTimer > 0`), 'polling must recover after a bad response');
  }
  run(`api = async () => (${JSON.stringify(validState)})`);
  await run(`load()`);
  assert.equal(element('load-error').hidden, true);
  run(`let finishState, stateStarted; const stateWaiting = new Promise(resolve => {stateStarted=resolve});
    api = () => new Promise(resolve => {finishState=resolve;stateStarted();})`);
  const outdatedState = run(`load()`);
  await run(`stateWaiting`);
  run(`api = async () => (${JSON.stringify(validState)})`);
  await run(`load()`);
  run(`finishState({credentials:[]})`);
  await outdatedState;
  assert.equal(run(`credentials[0].id`), 'valid-state', 'an aborted refresh must not overwrite newer data');
  run(`availableModels = ['available-model']; let submitted = false;
    api = async (path, options) => { if (path.endsWith('/run')) submitted = true; return ${JSON.stringify(validState)}; }`);
  await run(`startTest('fingerprint', {credential_ids:['valid-state'],model:'removed-model'})`);
  assert.equal(run(`submitted`), false);
  assert(element('flash .notice-message').textContent.includes('重新选择'));
  assert.equal(run(`pending`), false);
  run(`var statusServer = ${JSON.stringify(validState)}, statusCalls = [];
    api = async (path, options = {}) => {
      if (path.endsWith('/state')) return JSON.parse(JSON.stringify(statusServer));
      statusCalls.push([path, options.method, options.body]);
      if (!options.body.disabled) throw new Error('Denied');
      statusServer.credentials[0].disabled = true;
      return {status:'ok'};
    }`);
  element('app').hidden = false;
  await run(`setCredentialField('valid-state', 'disabled', true)`);
  assert.deepEqual(plain(run(`statusCalls`)), [[run(`BASE`) + '/credentials','PATCH',{id:'valid-state',disabled:true}]]);
  assert.equal(run(`credentials[0].disabled`), true);
  await run(`setCredentialField('valid-state', 'disabled', false)`);
  assert.equal(run(`credentials[0].disabled`), true, 'a rejected change must reload the CPA state');
  assert(element('flash .notice-message').textContent.includes('保存凭证设置失败：Denied'));
  run(`let finishStatus; api = (path) => path.endsWith('/state') ? Promise.resolve(JSON.parse(JSON.stringify(statusServer)))
    : new Promise(resolve => { finishStatus = () => { statusServer.credentials[0].disabled = false; resolve({status:'ok'}); }; })`);
  const enabling = run(`setCredentialField('valid-state', 'disabled', false)`);
  assert.equal(run(`pending`), false, 'switching one credential must not lock the page');
  await run(`load()`);
  assert.equal(run(`credentials[0].disabled`), true, 'in-flight changes do not alter confirmed credential state');
  assert.match(run(`credentialSwitch(credentials[0], 'disabled')`), /checked/, 'the switch displays its requested state while saving');
  assert.equal(run(`availableCredential(credentials[0])`), false, 'pending changes block model requests');
  assert.match(run(`credentialSwitch(credentials[0], "disabled")`), /aria-busy="true"[^>]*disabled/);
  run(`finishStatus()`);
  await enabling;
  assert.equal(run(`credentials[0].disabled || credentialChanges.has('valid-state')`), false);
  element('app').hidden = true;
  assert.equal(run(`fmtPercent(undefined)`), '—');
  assert(!run(`fingerprintResultHTML({status:'completed',model:'test',attribution:{prediction:'test',prediction_name:'test',probability:0.5,used_outputs:1,results:null}})`).includes('NaN'));
  run(`candySelected.add('a'); fingerprintSelected.add('a'); fingerprintExpanded.add('a'); showLogin('Expired')`);
  assert.equal(run(`credentials.length + candySelected.size + fingerprintSelected.size + fingerprintExpanded.size`), 0);
  assert.equal(element('app').hidden, true);
  assert.equal(element('login-error').textContent, 'Expired');
  assert.equal(element('login-form').hidden, false, 'an expired management key returns to manual login');
  assert(!element('fingerprint-rows').innerHTML.includes('data-fingerprint-run'));
  console.log('UI checks passed: host bridge, filters, plans, enable switches, model loading, fingerprint results and replay, refresh, panel authentication and themes, login reset, notices, metrics.');
})().catch(err => { console.error(err); process.exitCode = 1; });
