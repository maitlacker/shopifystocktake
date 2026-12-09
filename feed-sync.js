// feed-sync.js — Feed Studio: WMS-built Merchant Center supplemental feed.
// Replaces Channable. Daily cron recomputes popularity tiers, final-sale and
// new-arrival labels for every active product; Claude writes search-optimised
// titles (approve-first — a title only enters the feed once approved).
//
// Label plan (Merchant Center custom labels):
//   custom_label_0 = popularity tier  (HERO / STRONG / STANDARD / SLOW)
//   custom_label_1 = final-sale | full-price
//   custom_label_2 = new-arrival | catalogue
//   custom_label_3 = margin tier — served by the EXISTING /api/margin/feed.tsv
'use strict';

const fetch = require('node-fetch');
const cron  = require('node-cron');
const crypto = require('crypto');

let _pool      = null;
let _anthropic = null;

let isRunning       = false;   // feed recompute
let titlesRunning   = false;   // AI title generation
let lastRun         = null;
let lastResult      = null;
let lastError       = null;
let titlesLastError = null;
let titlesProgress  = null;

const MODEL = 'claude-opus-5-5';
const SHOPIFY_API = '2024-01';
const NEW_ARRIVAL_DAYS = 30;

// ── Shopify products ────────────────────────────────────────────────
async function fetchAllProducts() {
  const out = [];
  let url = `https://${process.env.SHOPIFY_SHOP}/admin/api/${SHOPIFY_API}/products.json?status=active&limit=250`;
  while (url) {
    const res = await fetch(url, {
      headers: { 'X-Shopify-Access-Token': process.env.SHOPIFY_ACCESS_TOKEN },
    });
    if (res.status === 429) {
      const wait = parseFloat(res.headers.get('retry-after') || '2') * 1000;
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }
    if (!res.ok) throw new Error(`Shopify products fetch ${res.status}`);
    const data = await res.json();
    out.push(...(data.products || []));
    const link = res.headers.get('link') || '';
    const m = link.match(/<([^>]+)>;\s*rel="next"/);
    url = m ? m[1] : null;
  }
  return out;
}

function isFinalSale(p) {
  const tags = String(p.tags || '').toLowerCase();
  return tags.includes('final sale') || tags.includes('final_sale');
}

function isExcluded(p) {
  const t = String(p.title || '').toLowerCase();
  return t.includes('x-redo') || t.includes('gift card') || t.includes('gift voucher')
      || t.includes('measuring tape');
}

function productStock(p) {
  return (p.variants || [])
    .filter((v) => v.inventory_management === 'shopify')
    .reduce((s, v) => s + (Number(v.inventory_quantity) || 0), 0);
}

function titleHash(p) {
  return crypto.createHash('md5')
    .update(`${p.title}|${p.product_type}|${p.tags}`).digest('hex');
}

// ── Popularity scoring ──────────────────────────────────────────────
// score = sales velocity + cart demand + proven ads conversions + stock depth
// Tiers by percentile; low stock caps the tier (can't push what we can't sell).
function tierFor(rankPct, stock) {
  let tier;
  if (rankPct <= 0.10) tier = 'HERO';
  else if (rankPct <= 0.35) tier = 'STRONG';
  else if (rankPct <= 0.75) tier = 'STANDARD';
  else tier = 'SLOW';
  if (stock < 10 && (tier === 'HERO' || tier === 'STRONG')) tier = 'STANDARD';
  return tier;
}

// ── Main recompute ──────────────────────────────────────────────────
async function runSync() {
  if (isRunning) return { skipped: true, reason: 'already running' };
  isRunning = true;
  lastError = null;
  const started = new Date();

  try {
    console.log('[feed] Fetching Shopify products…');
    const products = (await fetchAllProducts()).filter((p) => !isExcluded(p));
    console.log(`[feed] ${products.length} active products`);

    // Signals from the warehouse
    const q = (sql) => _pool.query(sql).then((r) => r.rows).catch((err) => {
      console.warn('[feed] signal query failed:', err.message);
      return [];
    });
    const [sales, carts, ads] = await Promise.all([
      q(`SELECT product_id, SUM(quantity)::int AS units FROM shopify_order_lines
         WHERE created_at >= NOW() - INTERVAL '30 days' AND NOT cancelled
         GROUP BY product_id`),
      q(`SELECT ccl.product_id, COUNT(DISTINCT ccl.checkout_id)::int AS carts
         FROM cart_checkout_lines ccl
         JOIN cart_checkouts cc ON cc.id = ccl.checkout_id
         WHERE cc.updated_at >= NOW() - INTERVAL '14 days'
         GROUP BY ccl.product_id`),
      q(`SELECT product_id, SUM(conversions)::float AS conv, SUM(cost)::float AS cost
         FROM google_ads_product_daily
         WHERE date >= CURRENT_DATE - 30::int AND product_id IS NOT NULL
         GROUP BY product_id`),
    ]);
    const salesMap = new Map(sales.map((r) => [String(r.product_id), r.units]));
    const cartsMap = new Map(carts.map((r) => [String(r.product_id), r.carts]));
    const adsMap   = new Map(ads.map((r)   => [String(r.product_id), r]));

    // Score every product
    const scored = products.map((p) => {
      const id    = String(p.id);
      const stock = productStock(p);
      const units = salesMap.get(id) || 0;
      const crt   = cartsMap.get(id) || 0;
      const a     = adsMap.get(id) || { conv: 0, cost: 0 };
      const score = units * 3 + crt * 2 + Number(a.conv) * 5 + Math.min(stock, 100) * 0.2;
      return { p, id, stock, units, carts: crt, adsConv: Number(a.conv), adsCost: Number(a.cost), score };
    });
    scored.sort((x, y) => y.score - x.score);

    const cutoff = new Date(Date.now() - NEW_ARRIVAL_DAYS * 86400000);
    let upserted = 0, variantRows = 0;
    for (let i = 0; i < scored.length; i++) {
      const s = scored[i];
      const tier = tierFor((i + 1) / scored.length, s.stock);
      const hash = titleHash(s.p);
      await _pool.query(
        `INSERT INTO google_feed_products
           (product_id, title_original, product_type, tags, published_at, image_url, stock,
            popularity_tier, popularity_score, units_30d, carts_14d, ads_conv_30d, ads_cost_30d,
            final_sale, new_arrival, title_hash, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,NOW())
         ON CONFLICT (product_id) DO UPDATE SET
           title_original = EXCLUDED.title_original,
           product_type = EXCLUDED.product_type,
           tags = EXCLUDED.tags,
           published_at = EXCLUDED.published_at,
           image_url = EXCLUDED.image_url,
           stock = EXCLUDED.stock,
           popularity_tier = EXCLUDED.popularity_tier,
           popularity_score = EXCLUDED.popularity_score,
           units_30d = EXCLUDED.units_30d,
           carts_14d = EXCLUDED.carts_14d,
           ads_conv_30d = EXCLUDED.ads_conv_30d,
           ads_cost_30d = EXCLUDED.ads_cost_30d,
           final_sale = EXCLUDED.final_sale,
           new_arrival = EXCLUDED.new_arrival,
           -- a changed source title invalidates the AI title (needs re-approval)
           title_approved = CASE WHEN google_feed_products.title_hash IS DISTINCT FROM EXCLUDED.title_hash
                                 THEN FALSE ELSE google_feed_products.title_approved END,
           title_ai = CASE WHEN google_feed_products.title_hash IS DISTINCT FROM EXCLUDED.title_hash
                           THEN NULL ELSE google_feed_products.title_ai END,
           title_hash = EXCLUDED.title_hash,
           updated_at = NOW()`,
        [s.p.id, s.p.title, s.p.product_type || '', s.p.tags || '',
         s.p.published_at, s.p.image?.src || s.p.images?.[0]?.src || null, s.stock,
         tier, s.score.toFixed(2), s.units, s.carts, s.adsConv, s.adsCost.toFixed(2),
         isFinalSale(s.p), s.p.published_at ? new Date(s.p.published_at) >= cutoff : false, hash]
      );
      upserted++;
      for (const v of s.p.variants || []) {
        await _pool.query(
          `INSERT INTO google_feed_variants (variant_id, product_id, updated_at)
           VALUES ($1,$2,NOW())
           ON CONFLICT (variant_id) DO UPDATE SET product_id = EXCLUDED.product_id, updated_at = NOW()`,
          [v.id, s.p.id]);
        variantRows++;
      }
    }

    // Drop products no longer active
    const activeIds = scored.map((s) => s.p.id);
    const { rowCount: removed } = await _pool.query(
      `DELETE FROM google_feed_products WHERE NOT (product_id = ANY($1::bigint[]))`, [activeIds]);
    await _pool.query(
      `DELETE FROM google_feed_variants WHERE NOT (product_id = ANY($1::bigint[]))`, [activeIds]);

    lastResult = { products: upserted, variants: variantRows, removed,
                   finalSale: scored.filter((s) => isFinalSale(s.p)).length };
    lastRun = started;
    console.log(`[feed] Done — ${JSON.stringify(lastResult)}`);
    return lastResult;
  } catch (err) {
    lastError = err.message;
    console.error('[feed] Sync error:', err.message);
    throw err;
  } finally {
    isRunning = false;
  }
}

// ── AI title generation (batched, cached, approve-first) ───────────
const TITLE_RULES = `You write Google Shopping product titles for The Self Styler, an Australian women's fashion label.
Rules for every title:
- Format: Women's {specific garment type with 1–2 genuinely descriptive style/fabric keywords} - {Colour} | The Self Styler
- The most search-relevant words (garment type, fabric, silhouette, colour) must appear in the FIRST 70 characters.
- Maximum 150 characters. Title Case. No promotional words (sale, % off, free shipping), no sizes, no emoji, no ALL-CAPS words.
- Use real attributes from the data given (e.g. "Crochet", "Linen", "Midi", "Wrap", "Puff Sleeve") — never invent fabrics or features not evidenced.
- Colour comes from the product data; if multiple colours, use the primary one from the title.
- Keep the style name if it helps (e.g. "Florence"), placed after the descriptive words, not before.`;

const TITLE_BATCH = 15;

async function titleBatch(batch) {
  const list = batch.map((p) =>
    `- product_id ${p.product_id}: title "${p.title_original}", type "${p.product_type || '?'}", tags "${String(p.tags || '').slice(0, 160)}"`
  ).join('\n');

  const msg = await _anthropic.messages.create({
    model: MODEL,
    max_tokens: 8000,
    messages: [{
      role: 'user',
      content: `${TITLE_RULES}\n\nWrite one title per product below. Respond with ONLY a JSON array: [{"product_id": <id>, "title": "<title>"}].\n\n${list}`,
    }],
  });
  if (msg.stop_reason === 'refusal') throw new Error('Model declined title generation');
  if (msg.stop_reason === 'max_tokens') throw new Error('Response truncated (max_tokens)');
  const text = (msg.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  const jm = text.match(/\[[\s\S]*\]/);
  if (!jm) throw new Error('No JSON array in title response');
  const titles = JSON.parse(jm[0]);

  let saved = 0;
  for (const t of titles) {
    if (!t.product_id || !t.title) continue;
    const { rowCount } = await _pool.query(
      `UPDATE google_feed_products
       SET title_ai = $2, ai_generated_at = NOW()
       WHERE product_id = $1`,
      [t.product_id, String(t.title).slice(0, 150)]);
    saved += rowCount;
  }
  return saved;
}

// maxProducts = null → work through EVERY product missing a title.
// A failed batch is retried once at half size, then skipped — the run continues.
async function generateTitles(maxProducts = null) {
  if (titlesRunning) return { skipped: true, reason: 'already running' };
  if (!_anthropic) throw new Error('Anthropic client not initialised');
  titlesRunning = true;
  titlesLastError = null;
  titlesProgress = { done: 0, total: 0, failed: 0 };

  try {
    const params = [];
    let limit = '';
    if (maxProducts) { params.push(maxProducts); limit = 'LIMIT $1'; }
    const { rows: todo } = await _pool.query(
      `SELECT product_id, title_original, product_type, tags
       FROM google_feed_products
       WHERE title_ai IS NULL
       ORDER BY popularity_score DESC NULLS LAST
       ${limit}`, params);
    titlesProgress.total = todo.length;
    if (todo.length === 0) return { generated: 0, failed: 0 };

    let generated = 0, failed = 0;
    for (let i = 0; i < todo.length; i += TITLE_BATCH) {
      const batch = todo.slice(i, i + TITLE_BATCH);
      try {
        generated += await titleBatch(batch);
      } catch (err) {
        console.warn(`[feed] Title batch failed (${err.message}) — retrying in halves`);
        for (const half of [batch.slice(0, 8), batch.slice(8)]) {
          if (!half.length) continue;
          try {
            generated += await titleBatch(half);
          } catch (err2) {
            failed += half.length;
            titlesLastError = err2.message;
            console.error('[feed] Title half-batch failed, skipping:', err2.message);
          }
        }
      }
      titlesProgress.done = generated;
      titlesProgress.failed = failed;
    }
    console.log(`[feed] Generated ${generated} AI titles (${failed} failed)`);
    return { generated, failed };
  } catch (err) {
    titlesLastError = err.message;
    console.error('[feed] Title generation error:', err.message);
    throw err;
  } finally {
    titlesRunning = false;
  }
}

function startTitleGeneration(maxProducts) {
  if (titlesRunning) return { started: false, reason: 'already running' };
  generateTitles(maxProducts).catch(() => {});
  return { started: true };
}

// ── Feed output ─────────────────────────────────────────────────────
async function buildFeedTsv() {
  const { rows } = await _pool.query(`
    SELECT v.variant_id, p.product_id,
           CASE WHEN p.title_approved THEN COALESCE(p.title_edited, p.title_ai) ELSE NULL END AS title,
           p.popularity_tier, p.final_sale, p.new_arrival,
           mt.margin_tier
    FROM google_feed_products p
    JOIN google_feed_variants v ON v.product_id = p.product_id
    LEFT JOIN margin_tags mt ON mt.variant_id = v.variant_id
    ORDER BY p.product_id, v.variant_id`);

  const prefix = process.env.FEED_OFFER_PREFIX || 'shopify_AU';
  const lines = ['id\ttitle\tcustom_label_0\tcustom_label_1\tcustom_label_2\tcustom_label_3'];
  for (const r of rows) {
    const title = r.title ? String(r.title).replace(/[\t\n\r]+/g, ' ').trim() : '';
    lines.push([
      `${prefix}_${r.product_id}_${r.variant_id}`,
      title,
      r.popularity_tier || '',
      r.final_sale ? 'final-sale' : 'full-price',
      r.new_arrival ? 'new-arrival' : 'catalogue',
      r.margin_tier || '',
    ].join('\t'));
  }
  return lines.join('\n');
}

// Token management (same fail-closed pattern as the margin feed)
async function getFeedToken() {
  const { rows } = await _pool.query(
    `SELECT value FROM app_settings WHERE key = 'google_feed_token'`);
  return rows[0]?.value || null;
}

async function ensureFeedToken() {
  let token = await getFeedToken();
  if (!token) {
    token = crypto.randomBytes(24).toString('hex');
    await _pool.query(
      `INSERT INTO app_settings (key, value, updated_at) VALUES ('google_feed_token', $1, NOW())
       ON CONFLICT (key) DO NOTHING`, [token]);
    token = await getFeedToken();
  }
  return token;
}

// ── Status / reads ──────────────────────────────────────────────────
async function getStatus() {
  const { rows } = await _pool.query(`
    SELECT COUNT(*)::int AS products,
           COUNT(*) FILTER (WHERE title_ai IS NOT NULL)::int  AS with_ai_title,
           COUNT(*) FILTER (WHERE title_approved)::int        AS approved,
           COUNT(*) FILTER (WHERE final_sale)::int            AS final_sale,
           COUNT(*) FILTER (WHERE new_arrival)::int           AS new_arrival,
           COUNT(*) FILTER (WHERE popularity_tier = 'HERO')::int     AS hero,
           COUNT(*) FILTER (WHERE popularity_tier = 'STRONG')::int   AS strong,
           COUNT(*) FILTER (WHERE popularity_tier = 'STANDARD')::int AS standard,
           COUNT(*) FILTER (WHERE popularity_tier = 'SLOW')::int     AS slow
    FROM google_feed_products`).catch(() => ({ rows: [{}] }));
  return {
    isRunning, titlesRunning, lastRun, lastResult, lastError,
    titlesLastError, titlesProgress,
    counts: rows[0] || {},
  };
}

// ── Cron — daily 03:10 UTC (after the 02:00 Google Ads sync) ───────
function startCron(pool, anthropicClient) {
  _pool      = pool;
  _anthropic = anthropicClient;

  const schedule = process.env.FEED_SYNC_CRON || '10 3 * * *';
  cron.schedule(schedule, async () => {
    console.log('[feed] Daily cron fired');
    try {
      await runSync();
      // Auto-generate titles for NEW products only (they queue unapproved)
      await generateTitles(40).catch((err) =>
        console.warn('[feed] cron title generation:', err.message));
    } catch (err) {
      console.error('[feed] Cron error:', err.message);
    }
  });
  console.log(`[feed] Feed sync cron scheduled: ${schedule}`);
}

module.exports = {
  startCron, runSync, startTitleGeneration, generateTitles,
  buildFeedTsv, getFeedToken, ensureFeedToken, getStatus,
};
