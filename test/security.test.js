import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const state = {
  kv: new Map(),
  resolvers: new Map(),
  globalAdmin: false,
  adminProjects: new Set(),
  editableIssues: new Set(),
  visibleIssues: new Set(),
  visibleProjects: [{ key: 'PRM', name: 'Promotions', id: '10' }],
  existingIssues: new Map(),
  createFail: false,
  deleteFailKeys: new Set(),
  jiraCalls: [],
  throwOnJira: false,
};
globalThis.__struckMock = state;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@forge/api' || specifier === '@forge/kvs' || specifier === '@forge/resolver') {
      return { url: `mock://${specifier}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'mock://@forge/resolver') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export default class Resolver {
            define(name, fn) { globalThis.__struckMock.resolvers.set(name, fn); }
            getDefinitions() { return globalThis.__struckMock.resolvers; }
          }
        `,
      };
    }
    if (url === 'mock://@forge/kvs') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export const kvs = {
            get: async (k) => globalThis.__struckMock.kv.get(k),
            set: async (k, v) => { globalThis.__struckMock.kv.set(k, v); },
            delete: async (k) => { globalThis.__struckMock.kv.delete(k); },
          };
        `,
      };
    }
    if (url === 'mock://@forge/api') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export function route(strings, ...values) {
            return strings.reduce((acc, s, i) => acc + s + (i < values.length ? String(values[i]) : ''), '');
          }
          function jsonRes(ok, status, data) {
            return { ok, status, json: async () => data, text: async () => JSON.stringify(data) };
          }
          async function handleJira(actor, path, opts = {}) {
            const s = globalThis.__struckMock;
            s.jiraCalls.push({ actor, path, method: opts.method ?? 'GET', body: opts.body });
            if (s.throwOnJira) throw new Error('Simulated Jira outage');
            if (path.startsWith('/rest/api/3/mypermissions')) {
              const u = new URL('https://example.test' + path);
              const perm = u.searchParams.get('permissions');
              const projectKey = u.searchParams.get('projectKey');
              const issueKey = u.searchParams.get('issueKey');
              let have = false;
              if (issueKey) have = perm === 'EDIT_ISSUES' && s.editableIssues.has(issueKey);
              else if (projectKey) have = perm === 'ADMINISTER_PROJECTS' && s.adminProjects.has(projectKey);
              else have = perm === 'ADMINISTER' && s.globalAdmin;
              return jsonRes(true, 200, { permissions: { [perm]: { havePermission: have } } });
            }
            if (path.startsWith('/rest/api/3/project/search')) {
              return jsonRes(true, 200, { values: s.visibleProjects });
            }
            if (path === '/rest/api/3/issue' && opts.method === 'POST') {
              if (s.createFail) return jsonRes(false, 403, { errorMessages: ['Cannot create issue'] });
              return jsonRes(true, 201, { key: 'PRM-99', id: '99' });
            }
            if (path.startsWith('/rest/api/3/issue/') && path.includes('/properties/struck')) {
              const key = path.slice('/rest/api/3/issue/'.length).split('/')[0];
              const issue = s.existingIssues.get(key);
              if (opts.method === 'PUT' && issue) {
                issue.properties.struck = JSON.parse(opts.body);
              }
              if (opts.method === 'DELETE' && issue) {
                delete issue.properties.struck;
              }
              return jsonRes(true, 200, {});
            }
            if (path.startsWith('/rest/api/3/issue/') && opts.method === 'DELETE') {
              const key = path.slice('/rest/api/3/issue/'.length).split('?')[0];
              if (s.deleteFailKeys.has(key)) return jsonRes(false, 500, {});
              s.existingIssues.delete(key);
              return jsonRes(true, 204, {});
            }
            if (path.startsWith('/rest/api/3/issue/')) {
              const key = path.slice('/rest/api/3/issue/'.length).split('?')[0];
              if (actor === 'user' && !s.visibleIssues.has(key)) return jsonRes(false, 404, {});
              const issue = s.existingIssues.get(key);
              return issue ? jsonRes(true, 200, issue) : jsonRes(false, 404, {});
            }
            return jsonRes(true, 200, {});
          }
          export default {
            asUser: () => ({ requestJira: (p, o) => handleJira('user', p, o) }),
            asApp: () => ({ requestJira: (p, o) => handleJira('app', p, o) }),
          };
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const { dailyRecheck } = await import('../src/resolvers/index.js');
const { actionCheckPromotion } = await import('../src/actions/index.js');
const { saveLines, applyFix, importCsv, recheckAll } = await import('../src/services/struck.js');
const { loadSample, removeSample, sampleStatus } = await import('../src/services/sample.js');
const { parseLocal } = await import('../src/engine/time.js');

function makePromoIssue(key, projectKey, lines) {
  return {
    key,
    id: key.replace(/\D/g, '') || '1',
    fields: {
      summary: `Promo ${key}`,
      status: { name: 'Draft' },
      project: { key: projectKey },
      issuetype: { name: 'Task' },
      description: null,
    },
    properties: {
      struck: { market: 'DE', startsAt: '2026-04-15', lines },
    },
  };
}

function reset({ globalAdmin = false, adminProjects = [], editable = [], visible = ['PRM-1'], visibleProjects = [{ key: 'PRM', name: 'Promotions', id: '10' }] } = {}) {
  state.kv.clear();
  state.jiraCalls.length = 0;
  state.globalAdmin = globalAdmin;
  state.adminProjects = new Set(adminProjects);
  state.editableIssues = new Set(editable);
  state.visibleIssues = new Set(visible);
  state.visibleProjects = visibleProjects;
  state.createFail = false;
  state.deleteFailKeys.clear();
  state.throwOnJira = false;

  state.kv.set('skus:DE', ['TV-55']);
  state.kv.set('markets', ['DE']);
  state.kv.set('series:DE:TV-55', {
    market: 'DE',
    sku: 'TV-55',
    name: '55-inch TV',
    launchedAt: null,
    rows: [
      { effectiveFrom: parseLocal('2026-03-01', 'Europe/Berlin'), priceMinor: 79900 },
      { effectiveFrom: parseLocal('2026-03-20', 'Europe/Berlin'), priceMinor: 69900 },
      { effectiveFrom: parseLocal('2026-04-01', 'Europe/Berlin'), priceMinor: 79900 },
    ],
    source: 'sample',
  });
  state.kv.set('promos', ['PRM-1', 'SEC-1', 'DEL-9']);
  state.kv.set('sample', { projectKey: 'PRM', issueKeys: ['PRM-1'], skus: [['DE', 'TV-55']], loadedAt: '2026-04-01T00:00:00Z' });

  state.existingIssues = new Map([
    ['PRM-1', makePromoIssue('PRM-1', 'PRM', [{ sku: 'TV-55', newPriceMinor: 65000, shownPriorMinor: 79900, shownPercent: 19, claimType: 'percent' }])],
    ['SEC-1', makePromoIssue('SEC-1', 'SEC', [{ sku: 'TV-55', newPriceMinor: 65000, shownPriorMinor: 79900, shownPercent: 19, claimType: 'percent' }])],
  ]);
}

test('recheckAll({ asApp: false }) never prunes restricted promotions; asApp: true prunes truly deleted 404s', async () => {
  reset({ visible: ['PRM-1'] });

  const userRun = await recheckAll({ asApp: false });
  assert.equal(userRun.checked, 1);
  assert.deepEqual(state.kv.get('promos'), ['PRM-1', 'SEC-1', 'DEL-9'], 'User recheck must NEVER drop restricted SEC-1 from site-wide registry');

  const appRun = await recheckAll({ asApp: true });
  assert.equal(appRun.checked, 2);
  assert.deepEqual(state.kv.get('promos'), ['PRM-1', 'SEC-1'], 'App recheck prunes genuinely deleted DEL-9 while retaining SEC-1');
});

test('saveLines and applyFix require EDIT_ISSUES and guard null maxPriceForClaimMinor', async () => {
  reset({ visible: ['PRM-1'], editable: [] });

  const deniedSave = await saveLines('PRM-1', {
    market: 'DE', startsAt: '2026-04-15',
    lines: [{ sku: 'TV-55', newPrice: '599.00', shownPrior: '699.00' }],
  });
  assert.equal(deniedSave.ok, false);
  assert.match(deniedSave.error, /permission to edit/i);
  assert.equal(state.jiraCalls.some((c) => c.path.includes('/properties/struck') && c.method === 'PUT'), false);

  const deniedFix = await applyFix('PRM-1', { sku: 'TV-55', fix: 'show-prior' });
  assert.equal(deniedFix.ok, false);
  assert.match(deniedFix.error, /permission to edit/i);

  // P2-1: read-only panel and check-promotion compute verdict without writing asApp issue property
  const roCheck = await actionCheckPromotion({ issueKey: 'PRM-1' });
  assert.equal(roCheck.ok, true);
  assert.equal(roCheck.overall, 'fail');
  const roPanel = await state.resolvers.get('panel')({ payload: { issueKey: 'PRM-1' }, context: {} });
  assert.equal(roPanel.ok, true);
  assert.equal(state.jiraCalls.some((c) => c.path.includes('/properties/struck') && c.method === 'PUT'), false, 'Read-only recheck must not write issue property');

  // Authorized editor: invalid shownPercent (100%) is safely rejected without corrupting newPriceMinor
  state.editableIssues.add('PRM-1');
  state.existingIssues.get('PRM-1').properties.struck.lines[0].shownPercent = 100;
  const badSetPrice = await applyFix('PRM-1', { sku: 'TV-55', fix: 'set-price' });
  assert.equal(badSetPrice.ok, false);
  assert.equal(state.existingIssues.get('PRM-1').properties.struck.lines[0].newPriceMinor, 65000, 'Must not corrupt newPriceMinor to null');

  // Restore valid line and verify authorized editor succeeds on show-prior and set-price
  state.existingIssues.get('PRM-1').properties.struck.lines[0].shownPercent = 19;
  const okFix = await applyFix('PRM-1', { sku: 'TV-55', fix: 'show-prior' });
  assert.equal(okFix.ok, true);
  assert.equal(state.existingIssues.get('PRM-1').properties.struck.lines[0].shownPriorMinor, 69900);
});

test('importCsv requires global ADMINISTER; loadSample and removeSample require ADMINISTER_PROJECTS', async () => {
  reset({ globalAdmin: false, adminProjects: [] });

  const csv = 'market,sku,name,effective_from,price\nDE,NEW-1,Lamp,2026-03-01,50.00';
  const deniedCsv = await importCsv(csv);
  assert.equal(deniedCsv.ok, false);
  assert.match(deniedCsv.error, /administrator/i);
  assert.equal(state.kv.get('series:DE:NEW-1'), undefined);

  const deniedLoad = await loadSample('PRM');
  assert.equal(deniedLoad.ok, false);
  assert.match(deniedLoad.error, /administer projects/i);

  const deniedRemove = await removeSample();
  assert.equal(deniedRemove.ok, false);
  assert.match(deniedRemove.error, /administer projects/i);
  assert.equal(state.jiraCalls.some((c) => c.method === 'DELETE'), false, 'Non-admin must never trigger asApp deletes');
  assert.ok(state.existingIssues.has('PRM-1'));

  // Admins succeed
  state.globalAdmin = true;
  const okCsv = await importCsv(csv);
  assert.equal(okCsv.ok, true);
  assert.ok(state.kv.get('series:DE:NEW-1'));

  state.adminProjects.add('PRM');
  const okRemove = await removeSample();
  assert.equal(okRemove.ok, true);
  assert.equal(state.kv.get('sample'), undefined);
});

test('sampleStatus and loadSample hide restricted sample projectKey/issueKeys; partial delete and failed create preserve KVS', async () => {
  // P1-4: sample loaded in restricted SEC project is hidden from user who only sees PRM
  reset({ adminProjects: ['PRM'], visibleProjects: [{ key: 'PRM', name: 'Promotions', id: '10' }] });
  state.kv.set('sample', { projectKey: 'SEC', issueKeys: ['SEC-1', 'SEC-2'], skus: [['DE', 'TV-55']], loadedAt: '2026-04-01T00:00:00Z' });

  assert.deepEqual(await sampleStatus(), { loaded: false });
  const page = await state.resolvers.get('page')({});
  assert.equal(page.ok, true);
  assert.deepEqual(page.sample, { loaded: false });
  assert.doesNotMatch(JSON.stringify(page), /SEC-1|SEC-2/);

  const alreadyLoaded = await loadSample('PRM');
  assert.equal(alreadyLoaded.ok, false);
  assert.doesNotMatch(alreadyLoaded.error, /SEC|SEC-1|SEC-2/, 'Must not leak restricted sample projectKey/issueKeys');

  const deniedRem = await removeSample();
  assert.equal(deniedRem.ok, false);
  assert.doesNotMatch(deniedRem.error, /SEC/, 'Must not leak restricted sample projectKey');

  // P2-2: loadSample with failing createItem writes ZERO series/sample to KVS
  state.kv.clear();
  state.createFail = true;
  const failedLoad = await loadSample('PRM');
  assert.equal(failedLoad.ok, false);
  assert.equal(state.kv.get('sample'), undefined);
  assert.equal(state.kv.get('skus:DE'), undefined, 'Failed createItem must not write sample series to KVS');

  // P2-2: removeSample with failing deleteItem preserves promos, series, and sample record
  reset({ adminProjects: ['PRM'] });
  state.deleteFailKeys.add('PRM-1');
  const failedRemove = await removeSample();
  assert.equal(failedRemove.ok, false);
  assert.ok(state.kv.get('sample'), 'Failed deleteItem must preserve sample record');
  assert.ok(state.kv.get('series:DE:TV-55'), 'Failed deleteItem must preserve sample price series');
  assert.ok(state.kv.get('promos').includes('PRM-1'), 'Failed deleteItem must preserve promo key');
});

test('dailyRecheck handles Jira outage cleanly without throwing', async () => {
  reset();
  state.throwOnJira = true;
  const res = await dailyRecheck();
  assert.equal(res.checked, 0);
  assert.deepEqual(state.kv.get('promos'), ['PRM-1', 'SEC-1', 'DEL-9']);
});
