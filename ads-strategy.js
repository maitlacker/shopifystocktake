// ads-strategy.js — AI Google Ads strategy reviews
// Claude analyses warehoused Google Ads + Shopify data against the agreed
// strategy baseline, and uses server-side web search for recent platform changes.
'use strict';

const cron = require('node-cron');
const adsMutate = require('./google-ads-mutate');

let _pool      = null;
let _anthropic = null;
let isRunning  = false;
let lastRun    = null;
let lastResult = null;
let lastError  = null;

const MODEL = 'claude-opus-5-5';

// ── Strategy baseline (condensed from the Dec 2026 strategy document) ──
const STRATEGY_BASELINE = `
STRATEGY BASELINE — The Self Styler Google Ads revamp (agreed December 2026)

Context: AU women's fashion ecommerce (Shopify). AU online women's fashion is ~A$3.6b growing ~15%/yr, AOV ~A$110, 1-in-3 shoppers deliberately wait for sales, BNPL (Afterpay) near-mandatory. Auction crowding rises ~60% in the two weeks before Black Friday.

Core posture: adopt every CONTROL Google ships immediately; adopt its AUTOMATION only behind guardrails; platform-reported ROAS overstates incremental value, so prefer incrementality evidence. AI Max was force-migrated onto eligible Search campaigns from Sep 2026 — independent retail data shows AI-matched traffic at roughly 35% lower ROAS and +16% CPA, so AI Max traffic is expansion volume to be audited and constrained (URL exclusions for cart/returns/size-guide; search-term matching off on brand).

Target architecture:
- 1–2 PMax campaigns as workhorse (brand excluded, Shopping override ON), ~50–65% of spend; healthy PMax puts 60–80% of its spend on the Shopping channel.
- Exact-match brand Search (5–15% of spend) — cheap insurance, owns brand traffic.
- One focused non-brand Search campaign (10–20%) judged on NEW-CUSTOMER acquisition, not last-click ROAS.
- Standard Shopping for new arrivals / long tail (PMax starves new drops).
- Demand Gen as a measured test (10–20% ceiling), product feed attached, judged on new customers at 60–90 days.
- Standalone remarketing capped ≤10–15% (measured at only ~16% incremental in a women's fashion case); retention belongs to email/SMS.

Targets: break-even ROAS = 1 ÷ contribution margin AFTER returns (apparel returns can exceed 30%). Working tROAS ~2.5–3.5; stricter (4+) only on clearance. Total ad spend 10–15% of revenue (20%+ only in deliberate growth mode). Scale on MARGINAL ROAS, not average.

Feed-as-targeting: titles front-load Brand + Product Type + colour/size in first ~70 chars; per-variant attributes under item_group_id with gender, age_group, size_system:AU, size_type, material, pattern; sale prices ONLY via sale_price + effective dates (never edit base price — kills strikethrough eligibility); custom labels automated from Shopify tags for new-arrival (<30 days) / sale / season / margin tier; cost_of_goods_sold attribute loaded for profit reporting.

Lifecycle: PMax New Customer VALUE mode (not "only" mode); retention goal on lapsed Customer Match lists; enhanced conversions + continuous Customer Match sync from Shopify/Klaviyo.

Seasonality playbook (AU): peaks = Click Frenzy (~10–12 Nov) → BFCM → Boxing Day; secondary = Afterpay Days (Mar + Aug), Mother's Day (May), EOFY (June), Father's Day (Sep); summer dresses build Oct–Feb, knitwear May–Jul. Freeze structure by late October; raise budgets 1–2 weeks AHEAD of peaks (budget/target changes don't trigger relearning; new campaigns and goal changes do); relax tROAS 10–20% through BFCM→Boxing Day; do NOT use Google seasonality adjustments for predictable peaks (6,000-account study: they roughly doubled cost inflation at BFCM).

Open tests: PMax vs standard Shopping built-in experiment; feed title A/B (brand position); Demand Gen pilot; brand-search geo-holdout incrementality (outside peak, with brand exclusions verified).
`.trim();

// ── Gather the data pack ────────────────────────────────────────────
async function gatherData() {
  const q = (sql, params) => _pool.query(sql, params).then(r => r.rows).catch(err => {
    console.warn('[ads-strategy] data query failed:', err.message);
    return [];
  });

  const [campaigns, campaignsPrev, channels, termsTop, termsWasted,
         assetGroups, customerSplit, pmaxTerms, pmaxCoverage,
         shopify, shopifyPrev, meta, stockValue, pushList] = await Promise.all([
    q(`SELECT campaign_id, MAX(campaign_name) AS name,
              SUM(cost)::float AS cost, SUM(clicks)::int AS clicks,
              SUM(impressions)::bigint AS impressions,
              SUM(conversions)::float AS conversions,
              SUM(conversion_value)::float AS conv_value
       FROM google_ads_daily
       WHERE date >= CURRENT_DATE - 30::int
       GROUP BY campaign_id HAVING SUM(cost) > 0 ORDER BY SUM(cost) DESC`),
    q(`SELECT campaign_id, SUM(cost)::float AS cost,
              SUM(conversions)::float AS conversions,
              SUM(conversion_value)::float AS conv_value
       FROM google_ads_daily
       WHERE date >= CURRENT_DATE - 60::int AND date < CURRENT_DATE - 30::int
       GROUP BY campaign_id`),
    q(`SELECT MAX(campaign_name) AS name, channel,
              SUM(cost)::float AS cost, SUM(conversions)::float AS conversions,
              SUM(conversion_value)::float AS conv_value
       FROM google_ads_channel_daily
       WHERE date >= CURRENT_DATE - 30::int
       GROUP BY campaign_id, channel HAVING SUM(cost) > 0
       ORDER BY SUM(cost) DESC LIMIT 40`),
    q(`SELECT search_term, MAX(campaign_name) AS campaign,
              SUM(cost)::float AS cost, SUM(clicks)::int AS clicks,
              SUM(conversions)::float AS conversions,
              SUM(conversion_value)::float AS conv_value
       FROM google_ads_search_terms
       WHERE date >= CURRENT_DATE - 30::int
       GROUP BY search_term ORDER BY SUM(cost) DESC LIMIT 25`),
    q(`SELECT search_term, MAX(campaign_name) AS campaign,
              SUM(cost)::float AS cost, SUM(clicks)::int AS clicks
       FROM google_ads_search_terms
       WHERE date >= CURRENT_DATE - 30::int
       GROUP BY search_term HAVING SUM(conversions) = 0 AND SUM(cost) > 5
       ORDER BY SUM(cost) DESC LIMIT 25`),
    q(`SELECT MAX(asset_group_name) AS name, MAX(campaign_name) AS campaign,
              SUM(cost)::float AS cost, SUM(conversions)::float AS conversions,
              SUM(conversion_value)::float AS conv_value
       FROM google_ads_asset_groups
       WHERE date >= CURRENT_DATE - 30::int
       GROUP BY asset_group_id HAVING SUM(cost) > 0
       ORDER BY SUM(cost) DESC LIMIT 25`),
    q(`SELECT customer_type, SUM(conversions)::float AS conversions,
              SUM(conversion_value)::float AS conv_value
       FROM google_ads_customer_split
       WHERE date >= CURRENT_DATE - 30::int
       GROUP BY customer_type`),
    q(`SELECT category_label, MAX(campaign_name) AS campaign,
              SUM(impressions)::bigint AS impressions, SUM(clicks)::int AS clicks,
              SUM(conversions)::float AS conversions
       FROM google_ads_pmax_terms
       WHERE as_of = (SELECT MAX(as_of) FROM google_ads_pmax_terms)
       GROUP BY category_label ORDER BY SUM(clicks) DESC LIMIT 25`),
    q(`SELECT campaign_name, products_serving, shopify_active
       FROM pmax_product_coverage
       WHERE snapshot_date = (SELECT MAX(snapshot_date) FROM pmax_product_coverage)`),
    q(`SELECT COALESCE(SUM(revenue),0)::float AS revenue, COALESCE(SUM(orders),0)::int AS orders
       FROM shopify_daily WHERE date >= CURRENT_DATE - 30::int`),
    q(`SELECT COALESCE(SUM(revenue),0)::float AS revenue, COALESCE(SUM(orders),0)::int AS orders
       FROM shopify_daily WHERE date >= CURRENT_DATE - 60::int AND date < CURRENT_DATE - 30::int`),
    q(`SELECT COALESCE(SUM(spend),0)::float AS spend, COALESCE(SUM(purchase_value),0)::float AS value
       FROM meta_ads_daily WHERE date >= CURRENT_DATE - 30::int`),
    q(`SELECT total_rrp::float, total_cost::float FROM stock_value_history
       ORDER BY date DESC LIMIT 1`),
    // Push candidates: deep-stock, high-margin products worth extra ad pressure
    q(`SELECT mp.product_id, mp.title, mp.total_inventory AS stock,
              ROUND(AVG((mt.sell_price - mt.cost_price) / NULLIF(mt.sell_price, 0)) * 100)::int AS margin_pct,
              COALESCE(MAX(s.units_30d), 0)::int AS units_30d,
              COALESCE(MAX(cw.carts), 0)::int    AS carts_14d
       FROM metafield_products mp
       LEFT JOIN margin_tags mt ON mt.product_id = mp.product_id
            AND mt.cost_price > 0 AND mt.sell_price > 0
       LEFT JOIN (SELECT product_id, SUM(quantity)::int AS units_30d
                  FROM shopify_order_lines
                  WHERE created_at >= NOW() - INTERVAL '30 days' AND NOT cancelled
                  GROUP BY product_id) s ON s.product_id = mp.product_id
       LEFT JOIN (SELECT ccl.product_id, COUNT(DISTINCT ccl.checkout_id)::int AS carts
                  FROM cart_checkout_lines ccl
                  JOIN cart_checkouts cc ON cc.id = ccl.checkout_id
                  WHERE cc.updated_at >= NOW() - INTERVAL '14 days'
                  GROUP BY ccl.product_id) cw ON cw.product_id = mp.product_id
       WHERE mp.status = 'active'
         AND mp.total_inventory >= 30
         AND mp.title NOT ILIKE '%x-redo%'
       GROUP BY mp.product_id, mp.title, mp.total_inventory
       ORDER BY mp.total_inventory *
                COALESCE(AVG((mt.sell_price - mt.cost_price) / NULLIF(mt.sell_price, 0)), 0.5) DESC
       LIMIT 25`),
  ]);

  // Live current settings (budgets, tROAS, status) straight from the API
  let liveSettings = [];
  try {
    liveSettings = await adsMutate.getAllCampaignSettings();
  } catch (err) {
    console.warn('[ads-strategy] live settings fetch failed:', err.message);
  }

  return { campaigns, campaignsPrev, channels, termsTop, termsWasted,
           assetGroups, customerSplit, pmaxTerms, pmaxCoverage, liveSettings, pushList,
           shopify: shopify[0] || {}, shopifyPrev: shopifyPrev[0] || {},
           meta: meta[0] || {}, stockValue: stockValue[0] || null };
}

// ── Build the prompt ────────────────────────────────────────────────
const money = (n) => '$' + Number(n || 0).toLocaleString('en-AU', { maximumFractionDigits: 0 });
const roas  = (v, c) => (Number(c) > 0 ? (Number(v) / Number(c)).toFixed(2) + 'x' : 'n/a');

function buildPrompt(d) {
  const prevByCampaign = {};
  for (const p of d.campaignsPrev) prevByCampaign[p.campaign_id] = p;

  let out = `You are the senior Google Ads strategist for The Self Styler, an Australian women's fashion ecommerce retailer (Shopify). Today is ${new Date().toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })} (Brisbane).

Below is (A) the agreed strategy baseline, and (B) the last 30 days of actual account data warehoused from the Google Ads API, with prior-30-day comparisons. Your job is to review the account AGAINST the baseline and produce this month's strategy review.

=== (A) STRATEGY BASELINE ===
${STRATEGY_BASELINE}

=== (B) ACCOUNT DATA — LAST 30 DAYS ===

CAMPAIGNS (vs prior 30 days):\n`;

  for (const c of d.campaigns) {
    const p = prevByCampaign[c.campaign_id];
    out += `- ${c.name} [id ${c.campaign_id}]: spend ${money(c.cost)}, conv ${Number(c.conversions).toFixed(0)}, value ${money(c.conv_value)}, ROAS ${roas(c.conv_value, c.cost)}`;
    if (p) out += ` (prior: spend ${money(p.cost)}, ROAS ${roas(p.conv_value, p.cost)})`;
    out += '\n';
  }

  if (d.liveSettings && d.liveSettings.length > 0) {
    out += `\nCURRENT CAMPAIGN SETTINGS (live from the API right now):\n`;
    for (const s of d.liveSettings) {
      out += `- ${s.name} [id ${s.id}]: ${s.channelType}, ${s.status}, daily budget ${s.dailyBudgetAud != null ? money(s.dailyBudgetAud) : '?'}, bidding ${s.biddingType}${s.targetRoas ? ` tROAS ${s.targetRoas}` : ''}\n`;
    }
  }

  const totSpend = d.campaigns.reduce((s, c) => s + Number(c.cost), 0);
  const totValue = d.campaigns.reduce((s, c) => s + Number(c.conv_value), 0);
  const rev = Number(d.shopify.revenue || 0);
  const revPrev = Number(d.shopifyPrev.revenue || 0);
  const metaSpend = Number(d.meta.spend || 0);
  out += `TOTALS: Google spend ${money(totSpend)}, conv value ${money(totValue)}, blended ROAS ${roas(totValue, totSpend)}
Shopify revenue (30d): ${money(rev)} (prior 30d: ${money(revPrev)}) | orders ${d.shopify.orders || 0}
Meta Ads (30d): spend ${money(metaSpend)}, ROAS ${roas(d.meta.value, metaSpend)}
Total ad spend as % of revenue: ${rev > 0 ? (((totSpend + metaSpend) / rev) * 100).toFixed(1) : '?'}% | MER: ${roas(rev, totSpend + metaSpend)}\n`;

  if (d.stockValue) {
    const m = d.stockValue.total_rrp > 0 ? 1 - d.stockValue.total_cost / d.stockValue.total_rrp : null;
    if (m != null) out += `Blended stock margin at RRP (pre-returns): ${(m * 100).toFixed(0)}% → naive break-even ROAS ~${(1 / m).toFixed(1)}x BEFORE returns; remember apparel returns push true break-even higher.\n`;
  }

  const section = (title, rows, fmt) => {
    if (!rows || rows.length === 0) return `\n${title}: no data warehoused yet.\n`;
    return `\n${title}:\n` + rows.map(fmt).join('\n') + '\n';
  };

  out += section('CHANNEL SPLIT per campaign (PMax channel mix — healthy PMax = 60–80% Shopping/Search spend)', d.channels,
    (r) => `- ${r.name} · ${r.channel}: spend ${money(r.cost)}, conv ${Number(r.conversions).toFixed(0)}, ROAS ${roas(r.conv_value, r.cost)}`);

  out += section('TOP SEARCH TERMS BY SPEND (30d)', d.termsTop,
    (r) => `- "${r.search_term}" (${r.campaign}): ${money(r.cost)}, ${r.clicks} clicks, ${Number(r.conversions).toFixed(1)} conv, ROAS ${roas(r.conv_value, r.cost)}`);

  out += section('WASTED SPEND — search terms with $5+ spend and ZERO conversions (30d)', d.termsWasted,
    (r) => `- "${r.search_term}" (${r.campaign}): ${money(r.cost)}, ${r.clicks} clicks`);

  out += section('PMAX ASSET GROUPS (30d)', d.assetGroups,
    (r) => `- ${r.campaign} › ${r.name}: spend ${money(r.cost)}, conv ${Number(r.conversions).toFixed(0)}, ROAS ${roas(r.conv_value, r.cost)}`);

  out += section('NEW vs RETURNING customer conversions (30d)', d.customerSplit,
    (r) => `- ${r.customer_type}: ${Number(r.conversions).toFixed(0)} conv, ${money(r.conv_value)} value`);

  out += section('PMAX SEARCH CATEGORIES (last snapshot, 30d window)', d.pmaxTerms,
    (r) => `- "${r.category_label}" (${r.campaign}): ${Number(r.impressions).toLocaleString()} impr, ${r.clicks} clicks, ${Number(r.conversions).toFixed(0)} conv`);

  out += section('PMAX PRODUCT COVERAGE (latest snapshot)', d.pmaxCoverage,
    (r) => `- ${r.campaign_name}: ${r.products_serving} products serving${r.shopify_active ? ` of ${r.shopify_active} active in Shopify` : ''}`);

  out += section('PUSH CANDIDATES — deep-stock / high-margin products (stock ≥30, ranked by stock × margin; these can sustain a lower tROAS i.e. higher CPC, and deserve extra ad pressure)', d.pushList,
    (r) => `- ${r.title} [product ${r.product_id}]: ${r.stock} units in stock, margin ${r.margin_pct != null ? r.margin_pct + '%' : '?'}, ${r.units_30d} sold 30d, ${r.carts_14d} carts 14d`);

  out += `
=== YOUR TASK ===
Use web search (up to ~6 searches) to check for Google Ads platform changes, Australian retail/ads news, and seasonal factors from the last ~6 weeks that are relevant to this account — then write this month's strategy review in markdown with EXACTLY these five sections:

## Scorecard
Spend, ROAS, MER and ad-spend-%-of-revenue vs the baseline targets (tROAS 2.5–3.5, spend 10–15% of revenue). Table or tight bullets, numbers first, 30d vs prior 30d.

## Strategy drift
Where the account data diverges from the baseline architecture and playbook: brand terms absorbing PMax/non-brand spend, channel mix outside 60–80% Shopping, wasted spend to negate, asset-group imbalances, new-customer share, coverage gaps. Only flag what the data actually shows; if a data section is empty, name it as a warehousing gap, not a finding.

## What changed at Google
From your web searches: anything shipped/announced in the last ~6 weeks that this account should act on or watch, with dates. AU relevance filter. If genuinely nothing material, say so in one line.

## Actions — next 30 days
Numbered, specific, executable in the Google Ads UI or Shopify/Merchant Center (name the campaign, the term, the setting). Order by impact. Include the exact negative keywords to add where the wasted-spend list justifies them, and tie actions to the current point in the AU seasonal calendar. Where the PUSH CANDIDATES list shows deep-stock/high-margin styles that are under-promoted (weak sales/carts relative to stock), recommend concrete pushes — creative/asset emphasis, and tROAS headroom on the campaigns carrying them (high margin justifies a lower tROAS target, i.e. a higher allowable CPC). Per-product bid segmentation needs feed custom labels, which are not plumbed yet — emit those as "manual" actions.

## Tests & watch list
Status of the baseline's open tests, plus anything to re-check next month.

Tone: direct senior-strategist, AUD, scannable. ~700–1000 words. Where you cite a web source, give a plain markdown link.

=== MACHINE-READABLE ACTIONS ===
After the review, append EXACTLY ONE fenced \`\`\`json block: an array of action objects mirroring your "Actions — next 30 days" items, in the same order. Allowed shapes:
- {"type":"add_negative_keywords","title":"...","campaign_id":"...","campaign_name":"...","keywords":[{"text":"...","match_type":"EXACT"|"PHRASE"|"BROAD"}],"reason":"..."}
- {"type":"adjust_budget","title":"...","campaign_id":"...","campaign_name":"...","current_daily_aud":N|null,"proposed_daily_aud":N,"reason":"..."}
- {"type":"adjust_troas","title":"...","campaign_id":"...","campaign_name":"...","current_troas":N|null,"proposed_troas":N,"reason":"..."}  (only for campaigns whose live bidding is MAXIMIZE_CONVERSION_VALUE)
- {"type":"pause_campaign"|"enable_campaign","title":"...","campaign_id":"...","campaign_name":"...","reason":"..."}
- {"type":"create_search_campaign","title":"...","name":"...","daily_budget_aud":N,"target_roas":N|null,"final_url":"https://...","keywords":[{"text":"...","match_type":"..."}],"negative_keywords":[...same shape...],"headlines":[5-15 strings, each ≤30 chars],"descriptions":[2-4 strings, each ≤90 chars],"reason":"..."}
- {"type":"manual","title":"...","detail":"..."} — for anything not executable via the API (feed/Merchant Center work, UI-only settings, Shopify changes, tests needing human setup)

Rules: campaign_id values must be copied EXACTLY from the data above — never invent one. Suggest create_search_campaign only when the review genuinely calls for a new campaign (it will be created PAUSED for human review; final_url must be a real page on theselfstyler.com). Budgets in whole AUD per day. Anything you cannot make concrete and safe goes out as "manual".`;

  return out;
}

// ── Claude call ─────────────────────────────────────────────────────
async function callClaude(prompt) {
  const params = {
    model: MODEL,
    max_tokens: 16000,
    output_config: { effort: 'high' },
    tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: 6 }],
    messages: [{ role: 'user', content: prompt }],
  };

  // Prefer the beta endpoint for server-side refusal fallback; fall back to GA.
  if (_anthropic.beta?.messages?.stream) {
    try {
      const stream = _anthropic.beta.messages.stream({
        ...params,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
      });
      return await stream.finalMessage();
    } catch (err) {
      console.warn('[ads-strategy] beta endpoint failed, retrying GA endpoint:', err.message);
    }
  }
  const stream = _anthropic.messages.stream(params);
  return await stream.finalMessage();
}

// ── Run a review ────────────────────────────────────────────────────
async function runReview(createdBy = 'manual') {
  if (isRunning) return { skipped: true, reason: 'already running' };
  if (!_anthropic) throw new Error('Anthropic client not initialised');

  isRunning = true;
  lastError = null;
  console.log('[ads-strategy] Gathering data…');

  try {
    const data   = await gatherData();
    const prompt = buildPrompt(data);
    console.log(`[ads-strategy] Calling ${MODEL} (prompt ${prompt.length} chars)…`);

    const msg = await callClaude(prompt);

    if (msg.stop_reason === 'refusal') {
      throw new Error('Model declined the request (refusal)' +
        (msg.stop_details?.category ? ` — category: ${msg.stop_details.category}` : ''));
    }
    if (msg.stop_reason === 'max_tokens') {
      console.warn('[ads-strategy] Response hit max_tokens — review may be truncated');
    }

    let content = (msg.content || [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
      .trim();
    if (!content) throw new Error('Empty response from model');

    // Extract the trailing machine-readable actions block
    let actions = [];
    const jsonMatch = content.match(/```json\s*([\s\S]*?)```\s*$/);
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[1]);
        if (Array.isArray(parsed)) actions = parsed;
        content = content.replace(jsonMatch[0], '').trim();
      } catch (err) {
        console.warn('[ads-strategy] actions JSON parse failed:', err.message);
      }
    }

    const searches = (msg.content || []).filter((b) => b.type === 'server_tool_use').length;

    const periodEnd = new Date().toISOString().slice(0, 10);
    const ps = new Date(); ps.setDate(ps.getDate() - 30);
    const periodStart = ps.toISOString().slice(0, 10);

    // Keep a compact snapshot (headline numbers only) for later comparison
    const snapshot = {
      googleSpend30d: data.campaigns.reduce((s, c) => s + Number(c.cost), 0),
      convValue30d:   data.campaigns.reduce((s, c) => s + Number(c.conv_value), 0),
      shopifyRevenue30d: Number(data.shopify.revenue || 0),
      metaSpend30d:   Number(data.meta.spend || 0),
      campaigns:      data.campaigns.map((c) => ({ name: c.name, cost: c.cost, convValue: c.conv_value })),
      webSearches:    searches,
    };

    const { rows } = await _pool.query(
      `INSERT INTO ads_strategy_reviews
         (period_start, period_end, content, model_used, data_snapshot, created_by)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [periodStart, periodEnd, content, msg.model || MODEL, JSON.stringify(snapshot), createdBy]
    );
    const reviewId = rows[0].id;

    // Store actions (executable flag from a basic shape check)
    let stored = 0;
    for (const a of actions) {
      if (!a || typeof a !== 'object' || !a.type) continue;
      const check = validateAction(a);
      await _pool.query(
        `INSERT INTO ads_strategy_actions (review_id, action_type, title, payload, executable, error)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [reviewId, String(a.type).slice(0, 40), String(a.title || a.name || a.type).slice(0, 300),
         JSON.stringify(a), check.ok, check.ok ? null : check.problem]
      );
      stored++;
    }

    lastResult = { ok: true, id: reviewId, chars: content.length, webSearches: searches, actions: stored };
    console.log(`[ads-strategy] Saved review id=${reviewId} (${content.length} chars, ${searches} web searches, ${stored} actions)`);
    return lastResult;
  } catch (err) {
    lastError = err.message;
    console.error('[ads-strategy] Review failed:', err.message);
    throw err;
  } finally {
    isRunning = false;
    lastRun   = new Date();
  }
}

// Fire-and-forget starter for the job-polling pattern
function startReview(createdBy) {
  if (isRunning) return { started: false, reason: 'already running' };
  runReview(createdBy).catch(() => {}); // error already captured in lastError
  return { started: true };
}

// ── Actions ─────────────────────────────────────────────────────────
// Basic shape check — the mutate module re-validates everything live
function validateAction(a) {
  const hasKw = (arr) => Array.isArray(arr) && arr.some((k) => k && k.text);
  switch (a.type) {
    case 'add_negative_keywords':
      if (!a.campaign_id) return { ok: false, problem: 'missing campaign_id' };
      if (!hasKw(a.keywords)) return { ok: false, problem: 'no keywords' };
      return { ok: true };
    case 'adjust_budget':
      if (!a.campaign_id) return { ok: false, problem: 'missing campaign_id' };
      if (!(Number(a.proposed_daily_aud) >= 1)) return { ok: false, problem: 'invalid proposed budget' };
      return { ok: true };
    case 'adjust_troas':
      if (!a.campaign_id) return { ok: false, problem: 'missing campaign_id' };
      if (!(Number(a.proposed_troas) > 0)) return { ok: false, problem: 'invalid tROAS' };
      return { ok: true };
    case 'pause_campaign':
    case 'enable_campaign':
      return a.campaign_id ? { ok: true } : { ok: false, problem: 'missing campaign_id' };
    case 'create_search_campaign':
      if (!(Number(a.daily_budget_aud) >= 1)) return { ok: false, problem: 'invalid budget' };
      if (!/^https:\/\//.test(a.final_url || '')) return { ok: false, problem: 'invalid final_url' };
      if (!hasKw(a.keywords)) return { ok: false, problem: 'no keywords' };
      if (!Array.isArray(a.headlines) || a.headlines.length < 3) return { ok: false, problem: 'needs ≥3 headlines' };
      if (!Array.isArray(a.descriptions) || a.descriptions.length < 2) return { ok: false, problem: 'needs ≥2 descriptions' };
      return { ok: true };
    default:
      return { ok: false, problem: 'manual' };
  }
}

async function getActions(reviewId) {
  const { rows } = await _pool.query(
    `SELECT * FROM ads_strategy_actions WHERE review_id = $1 ORDER BY id`, [reviewId]);
  return rows;
}

async function dismissAction(id, by) {
  const { rows } = await _pool.query(
    `UPDATE ads_strategy_actions SET status = 'dismissed', applied_by = $2, applied_at = NOW()
     WHERE id = $1 AND status = 'suggested' RETURNING id`, [id, by]);
  return rows.length > 0;
}

// Execute one action. `overrides` lets the UI adjust e.g. the daily budget.
async function implementAction(id, by, overrides = {}) {
  const { rows } = await _pool.query(`SELECT * FROM ads_strategy_actions WHERE id = $1`, [id]);
  const action = rows[0];
  if (!action) throw new Error('Action not found');
  if (action.status !== 'suggested') throw new Error(`Action is already ${action.status}`);

  const p = { ...action.payload, ...overrides };
  let result;
  try {
    switch (action.action_type) {
      case 'add_negative_keywords':
        result = await adsMutate.addNegativeKeywords(p.campaign_id, p.keywords);
        break;
      case 'adjust_budget':
        result = await adsMutate.adjustBudget(p.campaign_id, p.proposed_daily_aud);
        break;
      case 'adjust_troas':
        result = await adsMutate.adjustTroas(p.campaign_id, p.proposed_troas);
        break;
      case 'pause_campaign':
        result = await adsMutate.setCampaignStatus(p.campaign_id, 'PAUSED');
        break;
      case 'enable_campaign':
        result = await adsMutate.setCampaignStatus(p.campaign_id, 'ENABLED');
        break;
      case 'create_search_campaign':
        result = await adsMutate.createSearchCampaign(p);
        break;
      default:
        throw new Error(`"${action.action_type}" is a manual action — not executable via the API`);
    }
  } catch (err) {
    await _pool.query(
      `UPDATE ads_strategy_actions SET error = $2 WHERE id = $1`, [id, err.message]);
    throw err;
  }

  await _pool.query(
    `UPDATE ads_strategy_actions
     SET status = 'applied', result = $2, error = NULL, payload = $3, applied_by = $4, applied_at = NOW()
     WHERE id = $1`,
    [id, JSON.stringify(result), JSON.stringify(p), by]);

  console.log(`[ads-strategy] Action ${id} (${action.action_type}) applied by ${by}:`, JSON.stringify(result));
  return { action: action.action_type, title: action.title, result };
}

// ── Reads ───────────────────────────────────────────────────────────
async function getReviews(limit = 24) {
  const { rows } = await _pool.query(
    `SELECT id, period_start, period_end, model_used, created_by, generated_at,
            LENGTH(content) AS content_chars
     FROM ads_strategy_reviews ORDER BY generated_at DESC LIMIT $1`, [limit]);
  return rows;
}

async function getReview(id) {
  const { rows } = await _pool.query(
    `SELECT * FROM ads_strategy_reviews WHERE id = $1`, [id]);
  return rows[0] || null;
}

async function getDataCoverage() {
  const tables = [
    ['google_ads_daily',          'Campaign daily'],
    ['google_ads_channel_daily',  'Channel split'],
    ['google_ads_search_terms',   'Search terms'],
    ['google_ads_asset_groups',   'Asset groups'],
    ['google_ads_customer_split', 'New vs returning'],
  ];
  const out = [];
  for (const [table, label] of tables) {
    try {
      const { rows } = await _pool.query(
        `SELECT COUNT(*)::int AS rows, MAX(date)::text AS latest FROM ${table}`);
      out.push({ table, label, rows: rows[0].rows, latest: rows[0].latest });
    } catch (err) {
      out.push({ table, label, rows: 0, latest: null, error: err.message });
    }
  }
  try {
    const { rows } = await _pool.query(
      `SELECT COUNT(*)::int AS rows, MAX(as_of)::text AS latest FROM google_ads_pmax_terms`);
    out.push({ table: 'google_ads_pmax_terms', label: 'PMax search categories', rows: rows[0].rows, latest: rows[0].latest });
  } catch (err) {
    out.push({ table: 'google_ads_pmax_terms', label: 'PMax search categories', rows: 0, latest: null, error: err.message });
  }
  return out;
}

function getStatus() {
  return { isRunning, lastRun, lastResult, lastError, model: MODEL };
}

// ── Cron — monthly review, 20:00 UTC on the 1st (6am Brisbane on the 2nd) ──
function startCron(pool, anthropicClient) {
  _pool      = pool;
  _anthropic = anthropicClient;

  const schedule = process.env.ADS_STRATEGY_CRON || '0 20 1 * *';
  cron.schedule(schedule, async () => {
    console.log('[ads-strategy] Monthly cron fired');
    try { await runReview('cron'); }
    catch (err) { console.error('[ads-strategy] Cron error:', err.message); }
  });
  console.log(`[ads-strategy] Monthly review cron scheduled: ${schedule}`);
}

module.exports = { startCron, startReview, runReview, getReviews, getReview, getDataCoverage, getStatus,
                   getActions, implementAction, dismissAction };
