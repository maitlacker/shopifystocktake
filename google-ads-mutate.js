// google-ads-mutate.js — write operations against the Google Ads API.
// Safety model: every mutation is dry-run first (validateOnly: true) and only
// applied if validation passes. Shared budgets and portfolio bid strategies
// are refused (manual-only). New campaigns are ALWAYS created PAUSED.
'use strict';

const fetch = require('node-fetch');
const { getAccessToken } = require('./google-ads-sync');

const ADS_VERSION = process.env.GOOGLE_ADS_API_VERSION || 'v23';

function customerId() {
  return (process.env.GOOGLE_ADS_CUSTOMER_ID || '').replace(/-/g, '');
}

function extractAdsError(data, status) {
  const details = Array.isArray(data?.error?.details) ? data.error.details : [];
  const msgs = details
    .flatMap((d) => Array.isArray(d.errors) ? d.errors : [])
    .map((e) => e.message)
    .filter(Boolean);
  return `Google Ads ${status}: ${msgs.join('; ') || data?.error?.message || JSON.stringify(data).slice(0, 300)}`;
}

async function adsPost(path, body) {
  const accessToken = await getAccessToken();
  const headers = {
    'Authorization':   `Bearer ${accessToken}`,
    'developer-token': process.env.GOOGLE_ADS_DEVELOPER_TOKEN,
    'Content-Type':    'application/json',
  };
  const loginId = process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID;
  if (loginId) headers['login-customer-id'] = loginId.replace(/-/g, '');

  const res = await fetch(
    `https://googleads.googleapis.com/${ADS_VERSION}/customers/${customerId()}/${path}`,
    { method: 'POST', headers, body: JSON.stringify(body) }
  );
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; }
  catch { throw new Error(`Google Ads API returned non-JSON (status ${res.status})`); }
  if (!res.ok) throw new Error(extractAdsError(data, res.status));
  return data;
}

async function gaql(query) {
  const data = await adsPost('googleAds:search', { query });
  return data.results || [];
}

// Dry-run first, then apply for real
async function validateThenApply(path, body) {
  await adsPost(path, { ...body, validateOnly: true });
  return adsPost(path, body);
}

// ── Live campaign settings ──────────────────────────────────────────
async function getCampaignSettings(campaignId) {
  const id = Number(campaignId);
  if (!id) throw new Error('Invalid campaign id');
  const rows = await gaql(`
    SELECT campaign.id, campaign.name, campaign.status,
           campaign.advertising_channel_type,
           campaign.bidding_strategy_type,
           campaign.maximize_conversion_value.target_roas,
           campaign.campaign_budget,
           campaign_budget.amount_micros,
           campaign_budget.explicitly_shared
    FROM campaign WHERE campaign.id = ${id}
  `);
  if (rows.length === 0) throw new Error(`Campaign ${campaignId} not found in this account`);
  const r = rows[0];
  return {
    id: String(r.campaign?.id || ''),
    name: r.campaign?.name || '',
    status: r.campaign?.status || '',
    channelType: r.campaign?.advertisingChannelType || '',
    biddingType: r.campaign?.biddingStrategyType || '',
    targetRoas: r.campaign?.maximizeConversionValue?.targetRoas ?? null,
    budgetResource: r.campaign?.campaignBudget || null,
    dailyBudgetAud: r.campaignBudget?.amountMicros != null
      ? Number(r.campaignBudget.amountMicros) / 1_000_000 : null,
    budgetShared: !!r.campaignBudget?.explicitlyShared,
  };
}

// Current settings for ALL non-removed campaigns (for the review prompt)
async function getAllCampaignSettings() {
  const rows = await gaql(`
    SELECT campaign.id, campaign.name, campaign.status,
           campaign.advertising_channel_type,
           campaign.bidding_strategy_type,
           campaign.maximize_conversion_value.target_roas,
           campaign_budget.amount_micros
    FROM campaign WHERE campaign.status != 'REMOVED'
  `);
  return rows.map((r) => ({
    id: String(r.campaign?.id || ''),
    name: r.campaign?.name || '',
    status: r.campaign?.status || '',
    channelType: r.campaign?.advertisingChannelType || '',
    biddingType: r.campaign?.biddingStrategyType || '',
    targetRoas: r.campaign?.maximizeConversionValue?.targetRoas ?? null,
    dailyBudgetAud: r.campaignBudget?.amountMicros != null
      ? Number(r.campaignBudget.amountMicros) / 1_000_000 : null,
  }));
}

// ── Mutations ───────────────────────────────────────────────────────
const MATCH_TYPES = ['EXACT', 'PHRASE', 'BROAD'];
const normMatch = (m) => MATCH_TYPES.includes(String(m || '').toUpperCase())
  ? String(m).toUpperCase() : 'PHRASE';

async function addNegativeKeywords(campaignId, keywords) {
  const clean = (keywords || [])
    .map((k) => ({ text: String(k.text || '').trim().slice(0, 80), matchType: normMatch(k.match_type) }))
    .filter((k) => k.text);
  if (clean.length === 0) throw new Error('No keywords supplied');

  const operations = clean.map((k) => ({
    create: {
      campaign: `customers/${customerId()}/campaigns/${Number(campaignId)}`,
      negative: true,
      keyword: { text: k.text, matchType: k.matchType },
    },
  }));
  await validateThenApply('campaignCriteria:mutate', { operations });
  return { negativesAdded: clean.map((k) => `${k.matchType}: ${k.text}`) };
}

async function adjustBudget(campaignId, dailyAud) {
  const amount = Number(dailyAud);
  if (!(amount >= 1)) throw new Error('Daily budget must be at least $1');
  const s = await getCampaignSettings(campaignId);
  if (!s.budgetResource) throw new Error('Campaign has no budget resource');
  if (s.budgetShared) throw new Error('Campaign uses a SHARED budget — change it manually in the UI');

  await validateThenApply('campaignBudgets:mutate', {
    operations: [{
      update: { resourceName: s.budgetResource, amountMicros: String(Math.round(amount * 1_000_000)) },
      updateMask: 'amount_micros',
    }],
  });
  return { campaign: s.name, dailyBudgetFrom: s.dailyBudgetAud, dailyBudgetTo: amount };
}

async function adjustTroas(campaignId, troas) {
  const target = Number(troas);
  if (!(target > 0 && target < 100)) throw new Error('tROAS must be a multiple like 3.0 (= 300%)');
  const s = await getCampaignSettings(campaignId);
  if (s.biddingType !== 'MAXIMIZE_CONVERSION_VALUE') {
    throw new Error(`Campaign bidding is ${s.biddingType || 'unknown'} — tROAS edit is only supported for Maximise conversion value (portfolio strategies: change manually)`);
  }
  await validateThenApply('campaigns:mutate', {
    operations: [{
      update: {
        resourceName: `customers/${customerId()}/campaigns/${Number(campaignId)}`,
        maximizeConversionValue: { targetRoas: target },
      },
      updateMask: 'maximize_conversion_value.target_roas',
    }],
  });
  return { campaign: s.name, troasFrom: s.targetRoas, troasTo: target };
}

async function setCampaignStatus(campaignId, status) {
  if (!['PAUSED', 'ENABLED'].includes(status)) throw new Error('Status must be PAUSED or ENABLED');
  const s = await getCampaignSettings(campaignId);
  await validateThenApply('campaigns:mutate', {
    operations: [{
      update: {
        resourceName: `customers/${customerId()}/campaigns/${Number(campaignId)}`,
        status,
      },
      updateMask: 'status',
    }],
  });
  return { campaign: s.name, statusFrom: s.status, statusTo: status };
}

// Creates budget + Search campaign (PAUSED) + ad group + keywords +
// negatives + one responsive search ad, atomically (all-or-nothing).
async function createSearchCampaign(spec) {
  const cid = customerId();
  const name = String(spec.name || spec.title || '').trim().slice(0, 120);
  if (!name) throw new Error('Campaign name required');
  const daily = Number(spec.daily_budget_aud);
  if (!(daily >= 1)) throw new Error('Daily budget must be at least $1');
  const finalUrl = String(spec.final_url || '').trim();
  if (!/^https:\/\//.test(finalUrl)) throw new Error('final_url must be an https URL');

  const keywords = (spec.keywords || [])
    .map((k) => ({ text: String(k.text || '').trim().slice(0, 80), matchType: normMatch(k.match_type) }))
    .filter((k) => k.text);
  if (keywords.length === 0) throw new Error('At least one keyword required');

  const negatives = (spec.negative_keywords || [])
    .map((k) => ({ text: String(k.text || '').trim().slice(0, 80), matchType: normMatch(k.match_type) }))
    .filter((k) => k.text);

  const dedupe = (arr, max, maxLen) => [...new Set(
    (arr || []).map((t) => String(t || '').trim()).filter((t) => t && t.length <= maxLen)
  )].slice(0, max);
  const headlines    = dedupe(spec.headlines, 15, 30);
  const descriptions = dedupe(spec.descriptions, 4, 90);
  if (headlines.length < 3)    throw new Error(`Need ≥3 headlines of ≤30 chars (got ${headlines.length} valid)`);
  if (descriptions.length < 2) throw new Error(`Need ≥2 descriptions of ≤90 chars (got ${descriptions.length} valid)`);

  const budgetRes   = `customers/${cid}/campaignBudgets/-1`;
  const campaignRes = `customers/${cid}/campaigns/-2`;
  const adGroupRes  = `customers/${cid}/adGroups/-3`;

  const maximizeConversionValue = {};
  if (spec.target_roas != null && Number(spec.target_roas) > 0) {
    maximizeConversionValue.targetRoas = Number(spec.target_roas);
  }

  const mutateOperations = [
    { campaignBudgetOperation: { create: {
      resourceName: budgetRes,
      name: `${name} budget ${Date.now()}`,
      amountMicros: String(Math.round(daily * 1_000_000)),
      deliveryMethod: 'STANDARD',
      explicitlyShared: false,
    } } },
    { campaignOperation: { create: {
      resourceName: campaignRes,
      name,
      status: 'PAUSED',
      advertisingChannelType: 'SEARCH',
      campaignBudget: budgetRes,
      maximizeConversionValue,
      containsEuPoliticalAdvertising: 'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING',
      networkSettings: {
        targetGoogleSearch: true,
        targetSearchNetwork: false,
        targetContentNetwork: false,
        targetPartnerSearchNetwork: false,
      },
    } } },
    { adGroupOperation: { create: {
      resourceName: adGroupRes,
      name: 'Ad group 1',
      campaign: campaignRes,
      type: 'SEARCH_STANDARD',
      status: 'ENABLED',
    } } },
    ...keywords.map((k) => ({ adGroupCriterionOperation: { create: {
      adGroup: adGroupRes,
      status: 'ENABLED',
      keyword: { text: k.text, matchType: k.matchType },
    } } })),
    ...negatives.map((k) => ({ campaignCriterionOperation: { create: {
      campaign: campaignRes,
      negative: true,
      keyword: { text: k.text, matchType: k.matchType },
    } } })),
    { adGroupAdOperation: { create: {
      adGroup: adGroupRes,
      status: 'ENABLED',
      ad: {
        finalUrls: [finalUrl],
        responsiveSearchAd: {
          headlines:    headlines.map((t) => ({ text: t })),
          descriptions: descriptions.map((t) => ({ text: t })),
        },
      },
    } } },
  ];

  await validateThenApply('googleAds:mutate', { mutateOperations, partialFailure: false });
  return {
    created: name,
    status: 'PAUSED (review in Google Ads UI, then enable)',
    dailyBudgetAud: daily,
    keywords: keywords.length,
    negatives: negatives.length,
    headlines: headlines.length,
    descriptions: descriptions.length,
  };
}

module.exports = {
  getCampaignSettings, getAllCampaignSettings,
  addNegativeKeywords, adjustBudget, adjustTroas, setCampaignStatus,
  createSearchCampaign,
};
