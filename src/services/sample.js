// "Load sample data": price histories for 8 products in two markets and 5 promotion work items in a project the
// person picks. "Remove sample data" deletes exactly what was created. Work items are created as the person.

import { SAMPLE_PRODUCTS, SAMPLE_PROMOTIONS, toMinor } from '../engine/demo.js';
import { getProfile } from '../engine/profiles.js';
import { parseLocal } from '../engine/time.js';
import { normalizeSeries } from '../engine/prior.js';
import * as kv from '../store/kv.js';
import { createItem, deleteItem, listProjects, hasProjectPermission } from '../platform/jira.js';
import { saveLines, recheck } from './struck.js';

export async function sampleStatus(visibleProjects = null) {
  const s = await kv.getSample();
  if (!s) return { loaded: false };
  const visible = visibleProjects ?? new Set((await listProjects()).map((p) => p.key));
  if (!visible.has(s.projectKey)) return { loaded: false };
  return { loaded: true, projectKey: s.projectKey, issueKeys: s.issueKeys, loadedAt: s.loadedAt };
}

export async function loadSample(projectKey) {
  const key = String(projectKey || '').trim().toUpperCase();
  if (!key) return { ok: false, error: 'Pick a project for the sample promotions.' };
  if (!(await hasProjectPermission(key, 'ADMINISTER_PROJECTS'))) {
    return { ok: false, error: `You need Administer Projects permission on ${key} to load sample data.` };
  }
  const existing = await kv.getSample();
  if (existing) {
    const visible = new Set((await listProjects()).map((p) => p.key));
    const where = visible.has(existing.projectKey) ? `in ${existing.projectKey} (${existing.issueKeys.join(', ')})` : 'in another project';
    return { ok: false, error: `Sample data is already loaded ${where}. Remove it first.` };
  }
  const created = [];
  const problems = [];
  for (const promo of SAMPLE_PROMOTIONS) {
    const c = await createItem({ projectKey: key, summary: promo.summary, description: promo.brief, labels: ['struck-sample', 'promotion'] });
    if (!c.ok) {
      problems.push(`${promo.summary}: ${c.error}`);
      continue;
    }
    created.push({ key: c.key, promo });
  }
  if (!created.length) return { ok: false, error: `No work item could be created in ${key}. ${problems.join(' ')}` };
  for (const p of SAMPLE_PRODUCTS) {
    const profile = getProfile(p.market);
    const rows = normalizeSeries(p.rows.map(([d, price]) => ({ effectiveFrom: parseLocal(d, profile.timeZone), priceMinor: toMinor(price) })), profile.timeZone);
    await kv.saveSeries({ market: p.market, sku: p.sku, name: p.name, launchedAt: p.launchedAt ? parseLocal(p.launchedAt, profile.timeZone) : null, rows, source: 'sample' });
  }
  const issueKeys = [];
  for (const { key: issueKey, promo } of created) {
    issueKeys.push(issueKey);
    if (promo.lines.length) {
      const r = await saveLines(issueKey, { market: promo.market, startsAt: promo.startsAt, lines: promo.lines, via: 'sample' });
      if (!r.ok) problems.push(`${issueKey}: ${r.error}`);
    } else {
      // Brief only: store the market and start date so the agent can read the brief into lines.
      await recheck(issueKey, { promo: { market: promo.market, startsAt: promo.startsAt, lines: [] } });
    }
  }
  await kv.setSample({ projectKey: key, issueKeys, skus: SAMPLE_PRODUCTS.map((p) => [p.market, p.sku]), loadedAt: new Date().toISOString() });
  return { ok: true, projectKey: key, issueKeys, problems };
}

export async function removeSample() {
  const s = await kv.getSample();
  if (!s) return { ok: true, removed: [] };
  if (!(await hasProjectPermission(s.projectKey, 'ADMINISTER_PROJECTS'))) {
    const visible = new Set((await listProjects()).map((p) => p.key));
    const where = visible.has(s.projectKey) ? ` on ${s.projectKey}` : '';
    return { ok: false, error: `You need Administer Projects permission${where} to remove sample data.` };
  }
  const removed = [];
  const failed = [];
  for (const k of s.issueKeys) {
    const d = await deleteItem(k);
    if (d.ok) {
      removed.push(k);
      await kv.removePromoKey(k);
      await kv.clearFixLog(k);
    } else {
      failed.push(k);
    }
  }
  if (failed.length === 0) {
    for (const [market, sku] of s.skus ?? []) {
      const rec = await kv.getSeries(market, sku);
      if (rec?.source === 'sample') await kv.deleteSeries(market, sku);
    }
    await kv.setSample(null);
    return { ok: true, removed };
  }
  await kv.setSample({ ...s, issueKeys: failed });
  return { ok: false, removed, failed, error: `Could not delete ${failed.join(', ')}.` };
}
