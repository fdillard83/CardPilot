import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import dotenv from "dotenv";
import express from "express";
import OpenAI from "openai";
import { z, ZodError } from "zod";
import {
  deriveVisualYearVerification,
  ebayTradingCardCategoryId,
  EbayImageSearchClient,
} from "./ebay/image-search.mjs";
import { EbayApiError, EbayOAuthClient } from "./ebay/oauth-client.mjs";
import { EbayTaxonomyClient } from "./ebay/taxonomy.mjs";
import { listingReadiness } from "./ebay/listing-readiness.mjs";
import { calculateAuctionSchedule } from "./ebay/auction-schedule.mjs";
import { deliveredPricePosition, fulfillmentBuyerShippingCents, fulfillmentShippingService } from "./ebay/price-positioning.mjs";
import { listingEconomicsFromPreferences, listingProfitabilityAtTargets } from "./ebay/listing-economics.mjs";
import {
  EBAY_ANALYTICS_SCOPE,
  EbayListingEngagementService,
} from "./ebay/listing-engagement.mjs";
import {
  EbayListingDraftSchema,
  EbaySandboxSetupSchema,
  EbaySellingClient,
  decryptSellerToken,
  duplicateOfferId,
  editableEbayDraft,
  ebaySellerSetupResources,
  ebayShippingPolicyResource,
  encryptSellerToken,
  inventoryConditionForCard,
  resolvedEbaySellingScopes,
  shouldSyncCollectionValue,
  batchDraftUsingCollectionValue,
} from "./ebay/selling.mjs";
import { CatalogCandidateGenerator, RemoteCatalogCandidateGenerator } from "./identification/candidate-generator.mjs";
import { OpenAIEvidenceEngine } from "./identification/evidence-engine.mjs";
import { CachedEvidenceEngine } from "./identification/evidence-cache.mjs";
import { IdentificationEngine } from "./identification/identification-engine.mjs";
import {
  isReflectiveFinish,
  VisualImageMatcher,
} from "./identification/visual-image-matcher.mjs";
import {
  GoogleWebEvidenceProvider,
  googleVisionConfiguration,
  WebEvidenceOrchestrator,
} from "./identification/web-evidence-provider.mjs";
import {
  ImageIntakeError,
  parseImageIntake,
} from "./identification/image-intake.mjs";
import { createCorrectionLogger } from "./correction-log.mjs";
import { CollectionStore } from "./collection-store.mjs";
import { LocalCollectionRepository } from "./collection-repository.mjs";
import { ActiveMarketService } from "./valuation/active-market.mjs";
import {
  buildValuationRecommendation,
  recommendationForStrategy,
  ValuationRecommendationService,
} from "./valuation/recommendation.mjs";
import {
  TheCardApiClient,
  TheCardApiError,
} from "./sold-comps/the-card-api-client.mjs";
import { SoldCompsService } from "./sold-comps/sold-comps.mjs";
import {
  PokemonTcgApiError,
  PokemonTcgClient,
} from "./pokemon-tcg/client.mjs";
import { PokemonCatalogSearchService } from "./pokemon-tcg/catalog-search.mjs";
import { CandidateValuesSchema, CardIdentificationResultSchema, IdentificationReviewSubmissionSchema } from "./identification/contracts.mjs";
import { verifyCandidates } from "./identification/verification-engine.mjs";
import { buildMarketConsensusProfile } from "./identification/evidence-consensus.mjs";
import { TheCardCatalogClient } from "./the-card-api/catalog-client.mjs";
import {
  createSupabaseServices,
  supabaseConfiguration,
} from "./supabase/configuration.mjs";
import { requireCloudUser } from "./supabase/auth.mjs";
import {
  importLocalCollection,
  localImportStatus,
} from "./supabase/local-import.mjs";
import { assessAutopilot, shouldAutomaticallySaveValuation, shouldPrepareAutomaticEbayDraft } from "./autopilot/decision.mjs";
import { MarketFeedbackSubmissionSchema } from "./supabase/market-feedback.mjs";
import { listingHealth, optimizedListingDetails } from "./ebay/listing-health.mjs";
import {
  buildCrossPlayerDesignConsensus,
  buildVisualTitleConsensus,
  composeListingTitle,
} from "./ebay/title-consensus.mjs";
import { removeCollectionCardSafely } from "./ebay/collection-removal.mjs";
import { collectionSpreadsheetCsv } from "./collection-spreadsheet.mjs";
import { UsdCurrencyConverter } from "./currency/usd-converter.mjs";

const serverFile = fileURLToPath(import.meta.url);
const currentDirectory = path.dirname(serverFile);
dotenv.config({ path: path.resolve(currentDirectory, "../.env") });

const app = express();
const port = Number(process.env.PORT) || 8787;
const accuracyModel = process.env.OPENAI_MODEL || "gpt-5.6-sol";
// Identification accuracy is the product's primary constraint. Front-only scans
// therefore use the accuracy model unless an operator explicitly opts into a
// different latency/cost tradeoff with OPENAI_FAST_MODEL.
const fastModel = process.env.OPENAI_FAST_MODEL || accuracyModel;
const ebayClientId = process.env.EBAY_CLIENT_ID?.trim();
const ebayClientSecret = process.env.EBAY_CLIENT_SECRET?.trim();
const ebayConfigured = Boolean(ebayClientId && ebayClientSecret);
const ebayMarketplaceId =
  process.env.EBAY_MARKETPLACE_ID?.trim() || "EBAY_US";
const ebaySellEnvironment = process.env.EBAY_SELL_ENVIRONMENT?.trim() === "production"
  ? "production"
  : "sandbox";
const ebaySellConfigured = Boolean(
  process.env.EBAY_SELL_CLIENT_ID?.trim() &&
  process.env.EBAY_SELL_CLIENT_SECRET?.trim() &&
  process.env.EBAY_REDIRECT_URI_NAME?.trim() &&
  process.env.EBAY_TOKEN_ENCRYPTION_KEY?.trim(),
);
const adminEmails = new Set((process.env.ADMIN_EMAILS ?? "").split(",").map((email) => email.trim().toLowerCase()).filter(Boolean));
const withAdmin = (user) => user ? { ...user, isAdmin: Boolean(user.email && adminEmails.has(user.email.toLowerCase())) } : null;
const ebaySelling = ebaySellConfigured
  ? new EbaySellingClient({
      clientId: process.env.EBAY_SELL_CLIENT_ID.trim(),
      clientSecret: process.env.EBAY_SELL_CLIENT_SECRET.trim(),
      redirectUriName: process.env.EBAY_REDIRECT_URI_NAME.trim(),
      environment: ebaySellEnvironment,
    })
  : null;
const ebayListingEngagement = ebaySelling
  ? new EbayListingEngagementService({ ebayClient: ebaySelling })
  : null;
const ebayImageSearch = ebayConfigured
  ? new EbayImageSearchClient({
      oauthClient: new EbayOAuthClient({
        clientId: ebayClientId,
        clientSecret: ebayClientSecret,
      }),
      marketplaceId: ebayMarketplaceId,
    })
  : null;
const ebayTaxonomy = ebayConfigured
  ? new EbayTaxonomyClient({
      oauthClient: new EbayOAuthClient({ clientId: ebayClientId, clientSecret: ebayClientSecret }),
      marketplaceId: ebayMarketplaceId,
    })
  : null;
const visualImageMatcher = new VisualImageMatcher();
const usdCurrencyConverter = new UsdCurrencyConverter();
const activeMarket = ebayImageSearch
  ? new ActiveMarketService({
      ebayClient: ebayImageSearch,
      visualMatcher: visualImageMatcher,
      currencyConverter: usdCurrencyConverter,
    })
  : null;
const googleVisionConfig = googleVisionConfiguration();
const webEvidence = new WebEvidenceOrchestrator({
  providers: googleVisionConfig
    ? [new GoogleWebEvidenceProvider(googleVisionConfig)]
    : [],
});
const theCardApiKey = process.env.THE_CARD_API_KEY?.trim();
const soldComps = theCardApiKey
  ? new SoldCompsService({
      cardApiClient: new TheCardApiClient({ apiKey: theCardApiKey }),
      visualMatcher: visualImageMatcher,
      currencyConverter: usdCurrencyConverter,
    })
  : null;
const theCardCatalog = theCardApiKey
  ? new TheCardCatalogClient({ apiKey: theCardApiKey })
  : null;
const remoteCatalogCandidates = new RemoteCatalogCandidateGenerator({
  client: theCardCatalog,
  fallback: new CatalogCandidateGenerator(),
});
const pokemonTcgApiKey = process.env.POKEMON_TCG_API_KEY?.trim() || null;
const pokemonCatalog = new PokemonCatalogSearchService({
  client: new PokemonTcgClient({ apiKey: pokemonTcgApiKey }),
});
const valuationRecommendations = new ValuationRecommendationService({
  soldComps,
  activeMarket,
});
const correctionLogger = createCorrectionLogger({
  filePath: path.resolve(currentDirectory, "../.data/corrections.jsonl"),
});

const openaiEvidence = process.env.OPENAI_API_KEY
  ? new CachedEvidenceEngine({
      engine: new OpenAIEvidenceEngine({
        openai: new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: 60_000, maxRetries: 0 }),
        model: accuracyModel,
        fastModel,
      }),
    })
  : null;
const localCollectionStore = new CollectionStore({
  recordsFile: path.resolve(currentDirectory, "../.data/collection.json"),
  imagesDirectory: path.resolve(currentDirectory, "../.data/collection-images"),
});
const cloudConfiguration = supabaseConfiguration();
const cloudServices = createSupabaseServices(cloudConfiguration);
const localCollectionImportEnabled =
  process.env.LOCAL_COLLECTION_IMPORT_ENABLED === "true";
const collectionStore =
  cloudServices?.collection ??
  new LocalCollectionRepository({ store: localCollectionStore });

function recordProviderUsage(event) {
  if (!cloudServices?.providerUsage) return;
  void cloudServices.providerUsage.record(event).catch((error) => {
    console.warn("Provider usage telemetry was unavailable", error?.message ?? error);
  });
}

app.disable("x-powered-by");
app.use(express.json({ limit: "30mb" }));

function collectionUserId(request) {
  return request.cardPilotUser?.id ?? null;
}

function excludedObservationIds(request, queryName = "exclude") {
  const raw = request.query[queryName];
  if (raw === undefined) return [];
  const values = Array.isArray(raw) ? raw : [raw];
  if (
    values.length > 50 ||
    values.some(
      (value) =>
        typeof value !== "string" || value.length < 1 || value.length > 500,
    )
  ) {
    throw new TypeError("The removed pricing anchors are invalid.");
  }
  return [...new Set(values)];
}

async function learnedMarketExclusions(request, card, source) {
  if (!cloudServices?.marketFeedback || !request.cardPilotUser?.id) {
    return { ids: [], personalCount: 0, globalCount: 0 };
  }
  try {
    return await cloudServices.marketFeedback.learnedExclusions({
      userId: request.cardPilotUser.id,
      collectionId: card.collectionId,
      source,
      targetTitle: card.title,
    });
  } catch (error) {
    console.warn("Learned market exclusions were unavailable", error?.message ?? error);
    return { ids: [], personalCount: 0, globalCount: 0 };
  }
}

async function savedCardFrontDataUrl(userId, collectionId) {
  const image = await collectionStore.image(userId, collectionId, "front");
  if (!image) return null;
  if (image.filePath) {
    const contents = await readFile(image.filePath);
    if (!contents.length || contents.length > 12 * 1024 * 1024) return null;
    return `data:${image.mimeType};base64,${contents.toString("base64")}`;
  }
  if (!image.signedUrl) return null;
  const upstream = await fetch(image.signedUrl, { signal: AbortSignal.timeout(4_000) });
  if (!upstream.ok) return null;
  const contents = Buffer.from(await upstream.arrayBuffer());
  if (!contents.length || contents.length > 12 * 1024 * 1024) return null;
  const mimeType = upstream.headers.get("content-type")?.split(";")[0] ?? "image/jpeg";
  if (!new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]).has(mimeType)) return null;
  return `data:${mimeType};base64,${contents.toString("base64")}`;
}

async function marketIdentityContext(userId, card) {
  try {
    const sourceImageDataUrl = await savedCardFrontDataUrl(userId, card.collectionId);
    if (!sourceImageDataUrl) return { sourceImageDataUrl: null, identityConsensusPromise: Promise.resolve({}) };
    const identityConsensusPromise = webEvidence.configured
      ? webEvidence
          .analyze({
            frontImage: sourceImageDataUrl,
            backImage: null,
            frontDetailImages: [],
            backPhotoProvided: false,
          })
          .then((results) => buildMarketConsensusProfile(card.fields, results))
          .catch(() => ({}))
      : Promise.resolve({});
    return { sourceImageDataUrl, identityConsensusPromise };
  } catch (error) {
    console.warn("Market identity evidence degraded; continuing with confirmed details.", error?.message ?? error);
    return { sourceImageDataUrl: null, identityConsensusPromise: Promise.resolve({}) };
  }
}

app.get("/api/health", (_request, response) => {
  response.json({
    ok: true,
    configured: Boolean(process.env.OPENAI_API_KEY),
    services: {
      openaiConfigured: Boolean(process.env.OPENAI_API_KEY),
      googleVisionConfigured: webEvidence.configured,
      ebayConfigured,
      ebaySellingConfigured: ebaySellConfigured,
      ebaySellingEnvironment: ebaySellEnvironment,
      activeMarketConfigured: ebayConfigured,
      soldCompsConfigured: Boolean(soldComps),
      theCardCatalogConfigured: Boolean(theCardCatalog),
      pokemonCatalogAvailable: true,
      pokemonTcgApiKeyConfigured: Boolean(pokemonTcgApiKey),
      accountsConfigured: Boolean(cloudServices),
      collectionStorage: collectionStore.mode,
    },
  });
});

app.get("/api/auth/session", async (request, response) => {
  response.set("Cache-Control", "no-store");
  if (!cloudServices) {
    response.json({ mode: "local", user: null });
    return;
  }
  try {
    const user = await cloudServices.auth.userFromRequest(request, response);
    response.json({ mode: "supabase", user: withAdmin(user) });
  } catch (error) {
    console.error("CardPilot account session failed", error);
    response.status(503).json({
      error: "CardPilot could not check your account session. Please try again.",
    });
  }
});

app.post("/api/auth/signup", async (request, response) => {
  response.set("Cache-Control", "no-store");
  if (!cloudServices) {
    response.status(503).json({
      error: "Cloud accounts have not been configured for CardPilot yet.",
    });
    return;
  }
  try {
    const result = await cloudServices.auth.signUp(request.body);
    if (result.session) {
      cloudServices.auth.setSessionCookies(response, result.session);
    }
    response.status(201).json({
      user: withAdmin(result.user),
      confirmationRequired: result.confirmationRequired,
    });
  } catch (error) {
    if (error instanceof ZodError) {
      response.status(400).json({
        error: "Enter a valid email address and a password of at least 8 characters.",
      });
      return;
    }
    console.error("CardPilot account creation failed", {
      status: error?.status,
      code: error?.code,
    });
    response.status(error?.status === 429 ? 429 : 400).json({
      error:
        error?.status === 429
          ? "Too many account attempts. Wait a moment and try again."
          : "CardPilot could not create that account. Check the email and try again.",
    });
  }
});

app.post("/api/auth/login", async (request, response) => {
  response.set("Cache-Control", "no-store");
  if (!cloudServices) {
    response.status(503).json({
      error: "Cloud accounts have not been configured for CardPilot yet.",
    });
    return;
  }
  try {
    const result = await cloudServices.auth.signIn(request.body);
    cloudServices.auth.setSessionCookies(response, result.session);
    response.json({ user: withAdmin(result.user) });
  } catch (error) {
    if (!(error instanceof ZodError)) {
      console.error("CardPilot sign-in failed", {
        status: error?.status,
        code: error?.code,
      });
    }
    response.status(400).json({ error: "The email or password was not accepted." });
  }
});

app.post("/api/auth/logout", (_request, response) => {
  response.set("Cache-Control", "no-store");
  if (cloudServices) cloudServices.auth.clearSessionCookies(response);
  response.status(204).end();
});

app.post("/api/auth/forgot-password", async (request, response) => {
  response.set("Cache-Control", "no-store");
  if (!cloudServices) {
    response.status(503).json({
      error: "Cloud accounts have not been configured for CardPilot yet.",
    });
    return;
  }
  try {
    await cloudServices.auth.requestPasswordReset(request.body);
    response.json({
      message:
        "If that email belongs to a CardPilot account, a password-reset link has been sent.",
    });
  } catch (error) {
    if (error instanceof ZodError) {
      response.status(400).json({ error: "Enter a valid email address." });
      return;
    }
    if (error?.status === 429) {
      response.status(429).json({
        error: "Please wait before requesting another password-reset email.",
      });
      return;
    }
    console.error("CardPilot password reset request failed", {
      status: error?.status,
      code: error?.code,
    });
    response.json({
      message:
        "If that email belongs to a CardPilot account, a password-reset link has been sent.",
    });
  }
});

app.post("/api/auth/recovery-session", async (request, response) => {
  response.set("Cache-Control", "no-store");
  if (!cloudServices) {
    response.status(503).json({ error: "Cloud accounts are not configured." });
    return;
  }
  try {
    const result = await cloudServices.auth.establishRecoverySession(request.body);
    cloudServices.auth.setSessionCookies(response, result.session);
    response.json({ user: withAdmin(result.user) });
  } catch (error) {
    if (!(error instanceof ZodError)) {
      console.error("CardPilot recovery session failed", {
        status: error?.status,
        code: error?.code,
      });
    }
    response.status(400).json({
      error: "That password-reset link is invalid or has expired.",
    });
  }
});

app.post("/api/internal/ebay/run-schedules", async (request, response) => {
  const schedulerSecret = process.env.EBAY_SCHEDULER_SECRET?.trim();
  if (!schedulerSecret || request.headers.authorization !== `Bearer ${schedulerSecret}`) {
    return response.status(401).json({ error: "Scheduler authorization failed." });
  }
  response.json(await runDueEbaySchedules());
});

app.post("/api/internal/ebay/sync-sales", async (request, response) => {
  const schedulerSecret = process.env.EBAY_SCHEDULER_SECRET?.trim();
  if (!schedulerSecret || request.headers.authorization !== `Bearer ${schedulerSecret}`) {
    return response.status(401).json({ error: "Scheduler authorization failed." });
  }
  const connections = await cloudServices?.ebaySelling.connections(ebaySellEnvironment) ?? [];
  const results = [];
  for (const connection of connections) {
    try { results.push({ userId: connection.user_id, ok: true, ...(await syncEbaySalesForUser(connection.user_id)) }); }
    catch (error) { results.push({ userId: connection.user_id, ok: false, error: error.message ?? "Sync failed." }); }
  }
  response.json({ processed: results.length, results });
});

app.post("/api/internal/ebay/run-repricing", async (request, response) => {
  const schedulerSecret = process.env.EBAY_SCHEDULER_SECRET?.trim();
  if (!schedulerSecret || request.headers.authorization !== `Bearer ${schedulerSecret}`) {
    return response.status(401).json({ error: "Scheduler authorization failed." });
  }
  response.json(await runAutopilotRepricing());
});

async function runDueEbaySchedules() {
  if (process.env.EBAY_SCHEDULED_PUBLISHING_PAUSED?.trim().toLowerCase() === "true") {
    return { processed: 0, results: [], paused: true };
  }
  const due = await cloudServices?.ebaySelling.dueSchedules(ebaySellEnvironment) ?? [];
  const results = [];
  for (const schedule of due) {
    try {
      await cloudServices.ebaySelling.scheduleResult(schedule.userId, schedule.collectionId, { status: "processing" });
      const published = await publishEbayListing(schedule.userId, schedule.collectionId);
      await cloudServices.ebaySelling.scheduleResult(schedule.userId, schedule.collectionId, { status: "published" });
      results.push({ collectionId: schedule.collectionId, status: "published", listingId: published.ebayListingId });
    } catch (error) {
      await cloudServices.ebaySelling.scheduleResult(schedule.userId, schedule.collectionId, { status: "failed", errorMessage: error.message ?? "Scheduled publication failed." });
      results.push({ collectionId: schedule.collectionId, status: "failed" });
    }
  }
  return { processed: results.length, results };
}

async function runAutopilotRepricing(now = Date.now()) {
  const connections = await cloudServices?.ebaySelling.connections(ebaySellEnvironment) ?? [];
  const results = [];
  for (const connection of connections) {
    const userId = connection.user_id;
    try {
      const preferences = await cloudServices.preferences.get(userId);
      if (!preferences.autoRepriceEnabled && !preferences.autoListingOptimizationEnabled) continue;
      const drafts = await cloudServices.ebaySelling.drafts(userId);
      const token = await ebaySellerAccessToken(userId);
      const sellerConnection = await cloudServices.ebaySelling.connection(userId);
      const engagement = await ebayEngagementForDrafts(userId, drafts, sellerConnection);
      const policyCache = new Map();
      const marketingAuthorized = String(sellerConnection?.scopes ?? "").split(/\s+/).includes("https://api.ebay.com/oauth/api_scope/sell.marketing");
      for (const saved of drafts.filter((draft) => draft.status === "published" && draft.listingFormat === "FIXED_PRICE" && draft.ebayOfferId)) {
        const lastPriceDecisionAt = saved.automationRepricedAt ?? saved.publishedAt;
        if (!lastPriceDecisionAt) continue;
        const card = await collectionStore.get(userId, saved.collectionId);
        if (!card) continue;
        const listingEngagement = engagement.byListingId.get(String(saved.ebayListingId)) ?? {};
        const ageDays = saved.publishedAt ? (now - Date.parse(saved.publishedAt)) / 86_400_000 : 0;
        const impressions = Number.isFinite(Number(listingEngagement.impressionCount)) ? Number(listingEngagement.impressionCount) : null;
        const views = Number.isFinite(Number(listingEngagement.viewCount)) ? Number(listingEngagement.viewCount) : null;
        const watchers = Number.isFinite(Number(listingEngagement.watcherCount)) ? Number(listingEngagement.watcherCount) : null;
        const lowVisibility = ageDays >= preferences.listingLowImpressionDays && impressions !== null && impressions < preferences.listingLowImpressionCount;
        const lowClickThrough = impressions !== null && views !== null && impressions >= preferences.listingCtrMinimumImpressions && views / impressions < preferences.listingLowCtrPercent / 100;
        const viewedWithoutInterest = views !== null && views >= preferences.listingViewsWithoutWatchers && (watchers ?? 0) === 0;

        if (preferences.autoListingOptimizationEnabled && (lowVisibility || lowClickThrough || viewedWithoutInterest)) {
          let definitions = [];
          if (/^\d+$/.test(saved.categoryId) && ebayTaxonomy) {
            try { definitions = await ebayTaxonomy.itemAspects(saved.categoryId); } catch { /* title and photo checks remain available */ }
          }
          const health = listingHealth({
            card,
            draft: saved,
            definitions,
            engagement: listingEngagement,
            backAvailable: Boolean(card.images.backUrl),
            now,
            rules: {
              lowImpressionDays: preferences.listingLowImpressionDays,
              lowImpressionCount: preferences.listingLowImpressionCount,
              ctrMinimumImpressions: preferences.listingCtrMinimumImpressions,
              lowCtrPercent: preferences.listingLowCtrPercent,
              viewsWithoutWatchers: preferences.listingViewsWithoutWatchers,
            },
          });
          const shouldPromote = preferences.ebaySellingDefaults.promoteListings && marketingAuthorized && saved.promotion?.status !== "promoted";
          if (health.hasChanges || shouldPromote) {
            const optimized = await optimizeActiveEbayListing(userId, saved.collectionId, {
              promoteListings: shouldPromote,
              promotionAdRatePercent: preferences.ebaySellingDefaults.promotionAdRatePercent,
              token,
              engagement: listingEngagement,
              source: "automatic",
            });
            results.push({ userId, collectionId: card.collectionId, action: "listing_optimization", title: optimized.title });
            continue;
          }
        }

        if (!preferences.autoRepriceEnabled || (!lowClickThrough && !viewedWithoutInterest)) continue;
        if (now - new Date(lastPriceDecisionAt).getTime() < preferences.autoRepriceAfterDays * 86_400_000) continue;
        const draft = editableEbayDraft(saved);
        const position = await positioningForActiveListing(userId, card, saved, preferences, token, policyCache);
        if (!position.safeToReprice || position.limitedByMinimum || !position.shouldLower) continue;
        const originalPriceCents = draft.automationOriginalPriceCents ?? draft.priceCents;
        const originalPriceFloorCents = Math.ceil(originalPriceCents * preferences.autoRepriceFloorPercent / 100);
        const nextPriceCents = Math.max(
          position.proposedItemPriceCents,
          originalPriceFloorCents,
          preferences.autopilotMinimumPriceCents,
          effectiveListingFloor(card, preferences),
        );
        if (nextPriceCents >= draft.priceCents) continue;
        await assertListingCostSafety(userId, { ...draft, priceCents: nextPriceCents }, token, position.ownShippingCostCents);
        const sku = `cardpilot-${card.collectionId}`;
        const bulkResult = await ebaySelling.request(token, "/sell/inventory/v1/bulk_update_price_quantity", {
          method: "POST",
          body: { requests: [{ sku, shipToLocationAvailability: { quantity: 1 }, offers: [{
            offerId: saved.ebayOfferId,
            availableQuantity: 1,
            price: { value: (nextPriceCents / 100).toFixed(2), currency: draft.currency },
          }] }] },
        });
        const failed = bulkResult?.responses?.find((item) => Number(item.statusCode) >= 300 || item.errors?.length);
        if (failed) throw new Error(failed.errors?.[0]?.message ?? "eBay could not apply the automatic price update.");
        const repricedAt = new Date(now).toISOString();
        const before = interventionMetrics(listingEngagement, saved);
        await cloudServices.ebaySelling.saveDraft(userId, card.collectionId, {
          ...draft,
          priceCents: nextPriceCents,
          automationRepricedAt: repricedAt,
          automationReason: `Autopilot repriced this listing from $${(draft.priceCents / 100).toFixed(2)} to $${(nextPriceCents / 100).toFixed(2)} using exact delivered-price evidence.`,
          automationUpdatedAt: repricedAt,
          interventionHistory: appendIntervention(draft, {
            id: randomUUID(),
            type: "price_undercut",
            source: "automatic",
            createdAt: repricedAt,
            summary: `Automatically changed from $${(draft.priceCents / 100).toFixed(2)} to $${(nextPriceCents / 100).toFixed(2)} using exact delivered-price positioning.`,
            before,
            change: {
              previousPriceCents: draft.priceCents,
              priceCents: nextPriceCents,
              lowestCompetitorDeliveredPriceCents: position.lowestCompetitorDeliveredPriceCents,
              ownShippingCostCents: position.ownShippingCostCents,
              undercutCents: preferences.exactPriceUndercutCents,
              exactMatchCount: position.exactMatchCount,
              confidence: position.confidence,
            },
            outcomes: [],
          }),
        }, ebaySellEnvironment);
        if (shouldSyncCollectionValue(draft)) {
          await syncCollectionValueToListing(userId, card, nextPriceCents, draft.currency);
        }
        results.push({ userId, collectionId: card.collectionId, previousPriceCents: draft.priceCents, priceCents: nextPriceCents });
      }
    } catch (error) {
      results.push({ userId, status: "failed", error: error.message ?? "Automatic repricing failed." });
    }
  }
  return { processed: results.length, results };
}

const EbayListingImageReferenceSchema = z.object({
  userId: z.string().min(1).max(100),
  collectionId: z.string().min(1).max(100),
  side: z.enum(["front", "back"]),
}).strict();

app.get("/api/ebay/listing-image/:token", async (request, response) => {
  try {
    if (!cloudServices || !process.env.EBAY_TOKEN_ENCRYPTION_KEY) throw new Error("Unavailable");
    const reference = EbayListingImageReferenceSchema.parse(JSON.parse(
      decryptSellerToken(request.params.token, process.env.EBAY_TOKEN_ENCRYPTION_KEY),
    ));
    const draft = await cloudServices.ebaySelling.draft(reference.userId, reference.collectionId);
    if (!draft || draft.status === "ended" || !draft.listingImages?.includes(reference.side)) throw new Error("Unavailable");
    const image = await collectionStore.image(reference.userId, reference.collectionId, reference.side);
    if (!image?.signedUrl) throw new Error("Unavailable");
    const upstream = await fetch(image.signedUrl);
    if (!upstream.ok) throw new Error("Unavailable");
    response.set("Content-Type", upstream.headers.get("content-type") ?? "image/jpeg");
    response.set("Cache-Control", "public, max-age=3600");
    response.send(Buffer.from(await upstream.arrayBuffer()));
  } catch {
    response.status(404).end();
  }
});

if (cloudServices) {
  app.use("/api", requireCloudUser(cloudServices.auth));
}

app.get("/api/admin/overview", async (request, response) => {
  if (!request.cardPilotUser?.email || !adminEmails.has(request.cardPilotUser.email.toLowerCase())) {
    return response.status(403).json({ error: "Administrator access is required." });
  }
  try { response.json(await cloudServices.adminOverview.load()); }
  catch (error) {
    console.error("Admin overview failed", error);
    response.status(500).json({ error: "CardPilot could not load the administrator dashboard." });
  }
});

app.put("/api/account/password", async (request, response) => {
  if (!cloudServices || !request.cardPilotSession) {
    response.status(409).json({ error: "Cloud accounts are not enabled." });
    return;
  }
  try {
    const result = await cloudServices.auth.updatePassword(
      request.cardPilotSession,
      request.body,
    );
    if (result.session) cloudServices.auth.setSessionCookies(response, result.session);
    response.json({ user: withAdmin(result.user) });
  } catch (error) {
    if (error instanceof ZodError) {
      response.status(400).json({
        error: "Use a new password containing at least 8 characters.",
      });
      return;
    }
    console.error("CardPilot password update failed", {
      status: error?.status,
      code: error?.code,
    });
    response.status(400).json({
      error: request.body?.currentPassword
        ? "The current password was not accepted, or the new password is invalid."
        : "The new password could not be saved. Request a new reset link and try again.",
    });
  }
});

app.get("/api/account/preferences", async (request, response) => {
  if (!cloudServices) {
    response.json({
      valuationStrategy: "balanced",
      automationMode: "preview",
      autopilotMinConfidence: 0.95,
      autopilotApprovalAboveCents: null,
      autopilotMinimumPriceCents: 99,
      autoRepriceEnabled: false,
      autoRepriceAfterDays: 14,
      autoRepriceFloorPercent: 90,
      autoListingOptimizationEnabled: false,
      exactPriceUndercutCents: 5,
      listingLowImpressionDays: 7,
      listingLowImpressionCount: 25,
      listingCtrMinimumImpressions: 100,
      listingLowCtrPercent: 1,
      listingViewsWithoutWatchers: 10,
      autoValueEnabled: false,
      autoValueMaxCents: null,
      ebayConnectPromptDismissed: true,
      ebaySellingDefaults: {
        merchantLocationKey: "", fulfillmentPolicyId: "", paymentPolicyId: "", returnPolicyId: "",
        pricingStrategy: "balanced", sellFasterBelowCents: null, promoteListings: false, promotionAdRatePercent: 2,
      },
    });
    return;
  }
  try {
    response.json(await cloudServices.preferences.get(request.cardPilotUser.id));
  } catch (error) {
    console.error("Account preferences loading failed", error);
    response.status(500).json({ error: "CardPilot could not load account preferences." });
  }
});

app.put("/api/account/preferences", async (request, response) => {
  if (!cloudServices) {
    response.status(409).json({ error: "Cloud accounts are not enabled." });
    return;
  }
  try {
    response.json(
      await cloudServices.preferences.update(request.cardPilotUser.id, request.body),
    );
  } catch (error) {
    if (!(error instanceof ZodError)) {
      console.error("Account preferences update failed", error);
    }
    response.status(400).json({
      error: error instanceof ZodError
        ? error.issues[0]?.message ?? "Check the account-setting values and try again."
        : "CardPilot could not save these account settings.",
    });
  }
});

const EBAY_STATE_COOKIE = "cardpilot_ebay_state";
const EBAY_RETURN_COOKIE = "cardpilot_ebay_return";

function requestCookie(request, name) {
  return Object.fromEntries(
    (request.headers.cookie ?? "").split(";").map((part) => {
      const separator = part.indexOf("=");
      return separator < 0
        ? [part.trim(), ""]
        : [part.slice(0, separator).trim(), decodeURIComponent(part.slice(separator + 1))];
    }),
  )[name];
}

app.get("/api/ebay/selling/status", async (request, response) => {
  const connection = cloudServices && ebaySellConfigured
    ? await cloudServices.ebaySelling.connection(request.cardPilotUser.id)
    : null;
  const environmentMatches = connection?.environment === ebaySellEnvironment;
  response.json({
    configured: ebaySellConfigured,
    environment: ebaySellEnvironment,
    connected: Boolean(connection && environmentMatches),
    connectedAt: environmentMatches ? connection?.connected_at ?? null : null,
    reconnectRequired: Boolean(connection && !environmentMatches),
    marketingAuthorized: Boolean(
      environmentMatches && String(connection?.scopes ?? "").split(/\s+/)
        .includes("https://api.ebay.com/oauth/api_scope/sell.marketing"),
    ),
    analyticsAuthorized: Boolean(
      environmentMatches && String(connection?.scopes ?? "").split(/\s+/)
        .includes(EBAY_ANALYTICS_SCOPE),
    ),
  });
});

app.post("/api/ebay/selling/authorize", (request, response) => {
  if (!ebaySelling || !cloudServices) {
    response.status(409).json({ error: "eBay Sandbox selling is not configured yet." });
    return;
  }
  const state = randomUUID();
  response.append(
    "Set-Cookie",
    `${EBAY_STATE_COOKIE}=${encodeURIComponent(state)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${cloudConfiguration.secureCookies ? "; Secure" : ""}`,
  );
  const returnTo = request.body?.returnTo === "listing-queue" ? "listing-queue" : "";
  response.append(
    "Set-Cookie",
    returnTo
      ? `${EBAY_RETURN_COOKIE}=${returnTo}; Path=/; HttpOnly; SameSite=Lax; Max-Age=600${cloudConfiguration.secureCookies ? "; Secure" : ""}`
      : `${EBAY_RETURN_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${cloudConfiguration.secureCookies ? "; Secure" : ""}`,
  );
  response.json({ authorizationUrl: ebaySelling.authorizationUrl(state) });
});

app.get("/api/ebay/selling/callback", async (request, response) => {
  const expectedState = requestCookie(request, EBAY_STATE_COOKIE);
  const returnTo = requestCookie(request, EBAY_RETURN_COOKIE);
  const returnQuery = returnTo === "listing-queue" ? "&open=ebay-listings" : "";
  if (!ebaySelling || !expectedState || request.query.state !== expectedState || typeof request.query.code !== "string") {
    response.redirect(`${cloudConfiguration.appOrigin ?? "/"}?ebay=connection-error${returnQuery}`);
    return;
  }
  try {
    const token = await ebaySelling.exchangeCode(request.query.code);
    await cloudServices.ebaySelling.saveConnection(request.cardPilotUser.id, {
      environment: ebaySellEnvironment,
      encryptedRefreshToken: encryptSellerToken(
        token.refresh_token,
        process.env.EBAY_TOKEN_ENCRYPTION_KEY,
      ),
      scopes: resolvedEbaySellingScopes(token.scope),
    });
    response.append("Set-Cookie", `${EBAY_STATE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    response.append("Set-Cookie", `${EBAY_RETURN_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    response.redirect(`${cloudConfiguration.appOrigin ?? "/"}?ebay=connected${returnQuery}`);
  } catch (error) {
    console.error("eBay seller connection failed", { status: error?.status, code: error?.code });
    response.redirect(`${cloudConfiguration.appOrigin ?? "/"}?ebay=connection-error${returnQuery}`);
  }
});

app.delete("/api/ebay/selling/connection", async (request, response) => {
  if (!cloudServices) return response.status(409).json({ error: "Cloud accounts are required." });
  await cloudServices.ebaySelling.disconnect(request.cardPilotUser.id);
  response.status(204).end();
});

async function loadEbaySellerSetup(token) {
  const [locations, fulfillment, payment, returns] = await Promise.all([
      ebaySelling.request(token, "/sell/inventory/v1/location?limit=100"),
      ebaySelling.request(token, `/sell/account/v1/fulfillment_policy?marketplace_id=${ebayMarketplaceId}`),
      ebaySelling.request(token, `/sell/account/v1/payment_policy?marketplace_id=${ebayMarketplaceId}`),
      ebaySelling.request(token, `/sell/account/v1/return_policy?marketplace_id=${ebayMarketplaceId}`),
  ]);
  return {
    locations: (locations?.locations ?? []).map((item) => ({ id: item.merchantLocationKey, name: item.name })),
    fulfillmentPolicies: (fulfillment?.fulfillmentPolicies ?? []).map((item) => ({
      id: item.fulfillmentPolicyId, name: item.name,
      buyerShippingCostCents: fulfillmentBuyerShippingCents(item),
      shippingService: fulfillmentShippingService(item),
    })),
    paymentPolicies: (payment?.paymentPolicies ?? []).map((item) => ({ id: item.paymentPolicyId, name: item.name })),
    returnPolicies: (returns?.returnPolicies ?? []).map((item) => ({ id: item.returnPolicyId, name: item.name })),
  };
}

async function createEbaySandboxResource(label, operation) {
  try {
    return await operation();
  } catch (error) {
    const wrapped = new Error(`${label} could not be created. ${error.message ?? "eBay rejected the request."}`, { cause: error });
    wrapped.status = error?.status;
    wrapped.code = error?.code;
    throw wrapped;
  }
}

async function createEbaySellerDefaults(userId, input) {
  const token = await ebaySellerAccessToken(userId);
  const resources = ebaySellerSetupResources(input, ebayMarketplaceId, ebaySellEnvironment);
  const programs = await ebaySelling.request(token, "/sell/account/v1/program/get_opted_in_programs");
  const optedIn = (programs?.programs ?? []).some((program) => program.programType === "SELLING_POLICY_MANAGEMENT");
  if (!optedIn) {
    await createEbaySandboxResource("Business-policy enrollment", () => ebaySelling.request(token, "/sell/account/v1/program/opt_in", {
      method: "POST", body: { programType: "SELLING_POLICY_MANAGEMENT" },
    }));
  }
  const existing = await loadEbaySellerSetup(token);
  if (!existing.locations.length) {
    await createEbaySandboxResource("Inventory location", () => ebaySelling.request(token, `/sell/inventory/v1/location/${encodeURIComponent(resources.merchantLocationKey)}`, {
      method: "POST", body: resources.location,
    }));
  }
  if (!existing.fulfillmentPolicies.length) {
    await createEbaySandboxResource("Shipping policy", () => ebaySelling.request(token, "/sell/account/v1/fulfillment_policy", {
      method: "POST", body: resources.fulfillmentPolicy,
    }));
  }
  if (!existing.paymentPolicies.length) {
    await createEbaySandboxResource("Payment policy", () => ebaySelling.request(token, "/sell/account/v1/payment_policy", {
      method: "POST", body: resources.paymentPolicy,
    }));
  }
  if (!existing.returnPolicies.length) {
    await createEbaySandboxResource("Return policy", () => ebaySelling.request(token, "/sell/account/v1/return_policy", {
      method: "POST", body: resources.returnPolicy,
    }));
  }
  return loadEbaySellerSetup(token);
}

app.get("/api/ebay/selling/setup", async (request, response) => {
  try {
    const token = await ebaySellerAccessToken(request.cardPilotUser.id);
    response.json(await loadEbaySellerSetup(token));
  } catch (error) {
    response.status(502).json({ error: error.message ?? "CardPilot could not load eBay seller policies." });
  }
});

const EbayShippingChargeSchema = z.object({
  shippingCostCents: z.number().int().min(0).max(10_000),
  shippingService: z.enum(["STANDARD_ENVELOPE", "GROUND", "PRIORITY"]),
  confirmation: z.enum(["CREATE_SANDBOX_SHIPPING", "CREATE_PRODUCTION_SHIPPING"]),
}).strict();

async function ensureEbayShippingPolicy(token, shippingCostCents, shippingService) {
  const resource = ebayShippingPolicyResource(shippingCostCents, shippingService, ebayMarketplaceId, ebaySellEnvironment);
  let setup = await loadEbaySellerSetup(token);
  let policy = setup.fulfillmentPolicies.find((item) => item.name === resource.name);
  if (!policy) {
    await createEbaySandboxResource("Shipping policy", () => ebaySelling.request(token, "/sell/account/v1/fulfillment_policy", { method: "POST", body: resource }));
    setup = await loadEbaySellerSetup(token);
    policy = setup.fulfillmentPolicies.find((item) => item.name === resource.name);
  }
  if (!policy) throw new Error("eBay created the shipping policy but did not return it yet. Wait a moment and retry.");
  return { setup, policy };
}

app.post("/api/ebay/selling/shipping-policy", async (request, response) => {
  try {
    const input = EbayShippingChargeSchema.parse(request.body);
    const expected = ebaySellEnvironment === "production" ? "CREATE_PRODUCTION_SHIPPING" : "CREATE_SANDBOX_SHIPPING";
    if (input.confirmation !== expected) return response.status(400).json({ error: "Explicit shipping-policy confirmation is required." });
    const token = await ebaySellerAccessToken(request.cardPilotUser.id);
    const { setup, policy } = await ensureEbayShippingPolicy(token, input.shippingCostCents, input.shippingService);
    response.json({ ...setup, selectedFulfillmentPolicyId: policy.id });
  } catch (error) {
    response.status(error instanceof ZodError ? 400 : 502).json({ error: error.message ?? "CardPilot could not create that shipping charge." });
  }
});

app.get("/api/collection/:collectionId/ebay-categories", async (request, response) => {
  if (!ebayTaxonomy) return response.status(503).json({ error: "eBay category recommendations are not configured." });
  try {
    const card = await collectionStore.get(collectionUserId(request), request.params.collectionId);
    if (!card) return response.status(404).json({ error: "That saved card was not found." });
    const fields = card.fields;
    const category = String(fields.category ?? "").toLowerCase();
    const pokemon = category.includes("pokemon") || category.includes("pokémon") || fields.character;
    const query = pokemon
      ? `${fields.character ?? "Pokemon"} Pokemon individual trading card`
      : [fields.year, fields.player, fields.sport, "sports trading card"].filter(Boolean).join(" ");
    const suggestions = await ebayTaxonomy.suggestCategories(query);
    response.json({ query, suggestions, recommended: suggestions[0] ?? null });
  } catch (error) {
    response.status(502).json({ error: error.message ?? "CardPilot could not recommend an eBay category." });
  }
});

app.get("/api/collection/:collectionId/ebay-readiness", async (request, response) => {
  if (!ebayTaxonomy) return response.status(503).json({ error: "eBay listing requirements are not configured." });
  try {
    const card = await collectionStore.get(collectionUserId(request), request.params.collectionId);
    if (!card) return response.status(404).json({ error: "That saved card was not found." });
    const categoryId = String(request.query.categoryId ?? "");
    const definitions = await ebayTaxonomy.itemAspects(categoryId);
    const saved = await cloudServices.ebaySelling.draft(request.cardPilotUser.id, card.collectionId);
    const preferences = await cloudServices.preferences.get(request.cardPilotUser.id);
    const draft = saved ?? ebayDraftFromCard(card, sellingDefaultsForPreferences(preferences));
    response.json({ definitions, ...listingReadiness(card, { ...draft, categoryId }, definitions) });
  } catch (error) {
    response.status(error instanceof TypeError ? 400 : 502).json({ error: error.message ?? "CardPilot could not load eBay listing requirements." });
  }
});

app.post("/api/ebay/selling/setup/sandbox", async (request, response) => {
  if (ebaySellEnvironment !== "sandbox") {
    return response.status(403).json({ error: "Automatic seller setup is available only in eBay Sandbox." });
  }
  try {
    const input = EbaySandboxSetupSchema.parse(request.body);
    response.json(await createEbaySellerDefaults(request.cardPilotUser.id, input));
  } catch (error) {
    console.error("eBay Sandbox seller setup failed", { status: error?.status, code: error?.code });
    response.status(error instanceof ZodError ? 400 : 502).json({
      error: error instanceof ZodError ? error.issues[0]?.message : error.message ?? "CardPilot could not prepare the Sandbox seller account.",
    });
  }
});

const EbayProductionSetupSchema = EbaySandboxSetupSchema.extend({
  confirmation: z.literal("CREATE_PRODUCTION_DEFAULTS"),
}).strict();

app.post("/api/ebay/selling/setup/production", async (request, response) => {
  if (ebaySellEnvironment !== "production") {
    return response.status(403).json({ error: "Production seller setup is available only when eBay Production is enabled." });
  }
  try {
    const { confirmation: _confirmation, ...input } = EbayProductionSetupSchema.parse(request.body);
    response.json(await createEbaySellerDefaults(request.cardPilotUser.id, input));
  } catch (error) {
    console.error("eBay Production seller setup failed", { status: error?.status, code: error?.code });
    response.status(error instanceof ZodError ? 400 : 502).json({
      error: error instanceof ZodError ? error.issues[0]?.message : error.message ?? "CardPilot could not prepare the Production seller account.",
    });
  }
});

function accountValuationFloor(preferences) {
  return preferences?.preventValuationBelowFloor &&
    Number.isInteger(preferences.priceFloorCents)
    ? preferences.priceFloorCents
    : null;
}

function accountListingFloor(preferences) {
  return preferences?.preventListingBelowFloor &&
    Number.isInteger(preferences.priceFloorCents)
    ? preferences.priceFloorCents
    : null;
}

function sellingDefaultsForPreferences(preferences) {
  return {
    ...preferences.ebaySellingDefaults,
    accountMinimumListingPriceCents: accountListingFloor(preferences),
  };
}

function effectiveListingFloor(card, preferences) {
  return Math.max(
    1,
    card.minimumListingPriceCents ?? 1,
    accountListingFloor(preferences) ?? 1,
  );
}

function ebayDraftFromCard(card, defaults = {}, saleStrategyOptions = null) {
  const fields = card.fields;
  const referencePriceCents = saleStrategyOptions?.balanced?.amountCents ?? card.confirmedValuation?.amountCents ?? 100;
  const pricingStrategy = defaults.sellFasterBelowCents !== null &&
    referencePriceCents <= defaults.sellFasterBelowCents
    ? "sell_faster"
    : defaults.pricingStrategy ?? "balanced";
  const priceCents = Math.max(
    saleStrategyOptions?.[pricingStrategy]?.amountCents ?? referencePriceCents,
    card.minimumListingPriceCents ?? 1,
    defaults.accountMinimumListingPriceCents ?? 1,
  );
  const detailLines = [
    `Card: ${fields.player ?? fields.character ?? card.title}`,
    fields.year && `Year: ${fields.year}`,
    (fields.setOrInsert ?? fields.product) && `Set: ${fields.setOrInsert ?? fields.product}`,
    fields.cardNumber && `Card number: ${fields.cardNumber}`,
    fields.parallel && `Parallel / variant: ${fields.parallel}`,
    fields.serialNumber && `Serial numbering: ${fields.serialNumber}`,
    fields.autograph && "Autograph: Yes",
    fields.memorabilia && "Memorabilia / relic: Yes",
    fields.rookieStatus && "Rookie card: Yes",
    card.grading?.isGraded && `Grade: ${card.grading.company ?? ""} ${card.grading.grade ?? ""}`.trim(),
  ].filter(Boolean);
  return {
    title: composeListingTitle(card, card.listingTitleConsensus?.terms ?? []),
    description: `${detailLines.join("\n")}\n\nYou will receive the exact card shown. Please review the photographs carefully for condition and included details.`,
    priceCents,
    currency: card.confirmedValuation?.currency ?? "USD",
    condition: card.grading?.isGraded ? "LIKE_NEW" : "USED_VERY_GOOD",
    conditionDescription: card.grading?.isGraded
      ? `Professionally graded ${card.grading.company ?? ""} ${card.grading.grade ?? ""}. Certification: ${card.grading.certificationNumber ?? "see photographs"}.`.replace(/\s+/g, " ")
      : "Raw / ungraded trading card. Please review photographs for the exact condition.",
    categoryId: "",
    aspects: Object.fromEntries([
      [fields.player ? "Player/Athlete" : "Character", fields.player ?? fields.character],
      ["Sport", fields.sport],
      ["Team", fields.team],
      ["Set", fields.setOrInsert],
      ["Year Manufactured", fields.year],
      ["Card Number", fields.cardNumber],
      ["Parallel/Variety", fields.parallel],
      ["Manufacturer", fields.manufacturer],
    ].filter(([, value]) => typeof value === "string" && value.trim()).map(([name, value]) => [name, [value]])),
    merchantLocationKey: defaults.merchantLocationKey ?? "",
    fulfillmentPolicyId: defaults.fulfillmentPolicyId ?? "",
    paymentPolicyId: defaults.paymentPolicyId ?? "",
    returnPolicyId: defaults.returnPolicyId ?? "",
    listingFormat: "FIXED_PRICE",
    listingImages: ["front"],
    auctionDurationDays: 7,
    auctionStartPriceCents: Math.max(99, Math.round(priceCents * 0.6)),
    auctionReservePriceCents: 0,
    pricingStrategy,
    promoteListing: defaults.promoteListings === true,
    promotionAdRatePercent: defaults.promotionAdRatePercent ?? 2,
  };
}

async function prepareAutomaticEbayDraft(card, defaults, saleStrategyOptions) {
  let draft = ebayDraftFromCard(card, defaults, saleStrategyOptions);
  if (!ebayTaxonomy) return draft;
  const fields = card.fields;
  const category = String(fields.category ?? "").toLowerCase();
  const pokemon = category.includes("pokemon") || category.includes("pokémon") || fields.character;
  const query = pokemon
    ? `${fields.character ?? "Pokemon"} Pokemon individual trading card`
    : [fields.year, fields.player, fields.sport, "sports trading card"].filter(Boolean).join(" ");
  const categoryId = (await ebayTaxonomy.suggestCategories(query))[0]?.id ?? "";
  if (!categoryId) return draft;
  const definitions = await ebayTaxonomy.itemAspects(categoryId);
  const readiness = listingReadiness(card, { ...draft, categoryId }, definitions);
  return { ...draft, categoryId, aspects: readiness.aspects };
}

async function runCardAutopilot(userId, originalCard) {
  const preferences = await cloudServices.preferences.get(userId);
  let card = originalCard;
  let snapshot = null;
  let selectedRecommendation = null;
  try {
    snapshot = await valuationRecommendations.snapshot(card, {
      minimumValuationCents: accountValuationFloor(preferences),
    });
    selectedRecommendation = recommendationForStrategy(
      snapshot,
      preferences.valuationStrategy,
    );
    if (shouldAutomaticallySaveValuation({ card, preferences, recommendation: selectedRecommendation })) {
      card = await collectionStore.updateConfirmedValuation(userId, card.collectionId, {
        amountCents: selectedRecommendation.amountCents,
        currency: selectedRecommendation.currency,
        confidence: selectedRecommendation.confidence,
        method: selectedRecommendation.method,
        userAdjusted: false,
      }) ?? card;
    }
  } catch {
    // The exception status below explains that pricing evidence is incomplete.
  }

  if (!shouldPrepareAutomaticEbayDraft(preferences)) {
    return {
      card,
      draft: null,
      automation: { status: "preview", publish: false, reason: "Preview mode is enabled; no eBay draft was created." },
    };
  }

  let draft;
  try {
    draft = await prepareAutomaticEbayDraft(card, sellingDefaultsForPreferences(preferences), snapshot?.saleStrategyOptions ?? null);
  } catch {
    draft = ebayDraftFromCard(card, sellingDefaultsForPreferences(preferences), snapshot?.saleStrategyOptions ?? null);
  }
  const now = new Date().toISOString();
  draft = await cloudServices.ebaySelling.saveDraft(userId, card.collectionId, {
    ...draft,
    automationOriginalPriceCents: draft.priceCents,
    automationStatus: preferences.automationMode === "autopilot" ? "ready" : "preview",
    automationReason: preferences.automationMode === "autopilot" ? null : "Preview mode is enabled for this account.",
    automationUpdatedAt: now,
  }, ebaySellEnvironment);
  const editableDraft = editableEbayDraft(draft);
  let connection = null;
  try { connection = await cloudServices.ebaySelling.connection(userId); } catch { /* surfaced as an attention reason */ }
  const decision = assessAutopilot({
    card,
    preferences,
    recommendation: selectedRecommendation,
    connection,
    draft: editableDraft,
  });
  draft = await cloudServices.ebaySelling.saveDraft(userId, card.collectionId, {
    ...editableDraft,
    automationStatus: decision.status,
    automationReason: decision.reason,
    automationUpdatedAt: new Date().toISOString(),
  }, ebaySellEnvironment);
  if (!decision.publish) return { card, draft, automation: decision };

  const publishingDraft = await cloudServices.ebaySelling.saveDraft(userId, card.collectionId, {
    ...editableEbayDraft(draft),
    automationStatus: "publishing",
    automationReason: null,
    automationUpdatedAt: new Date().toISOString(),
  }, ebaySellEnvironment);
  try {
    const published = await publishEbayListing(userId, card.collectionId);
    const completed = await cloudServices.ebaySelling.saveDraft(userId, card.collectionId, {
      ...editableEbayDraft(publishingDraft),
      automationStatus: "published",
      automationReason: published.promotion?.status === "failed" ? published.promotion.error : null,
      automationUpdatedAt: new Date().toISOString(),
    }, ebaySellEnvironment);
    return { card, draft: { ...completed, ...published }, automation: { status: "published", publish: true, reason: null } };
  } catch (error) {
    const reason = error.message ?? "CardPilot could not complete automatic eBay publication.";
    const failed = await cloudServices.ebaySelling.saveDraft(userId, card.collectionId, {
      ...editableEbayDraft(publishingDraft),
      automationStatus: "failed",
      automationReason: reason,
      automationUpdatedAt: new Date().toISOString(),
    }, ebaySellEnvironment);
    return { card, draft: failed, automation: { status: "failed", publish: false, reason } };
  }
}

app.get("/api/collection/:collectionId/ebay-draft", async (request, response) => {
  if (!cloudServices) return response.status(409).json({ error: "Cloud accounts are required." });
  const card = await collectionStore.get(collectionUserId(request), request.params.collectionId);
  if (!card) return response.status(404).json({ error: "That saved card was not found." });
  const saved = await cloudServices.ebaySelling.draft(request.cardPilotUser.id, card.collectionId);
  const preferences = await cloudServices.preferences.get(request.cardPilotUser.id);
  const includeValuation = request.query.includeValuation !== "false";
  let saleStrategyOptions = null;
  if (includeValuation) {
    try {
      saleStrategyOptions = (await valuationRecommendations.snapshot(card)).saleStrategyOptions;
    } catch {
      // The confirmed value remains available when live pricing providers degrade.
    }
  }
  let generatedDraft = null;
  if (!saved) {
    try { generatedDraft = await prepareAutomaticEbayDraft(card, sellingDefaultsForPreferences(preferences), saleStrategyOptions); }
    catch { generatedDraft = ebayDraftFromCard(card, sellingDefaultsForPreferences(preferences), saleStrategyOptions); }
  }
  const draft = saved ?? generatedDraft;
  response.json({
    draft: request.query.preferCollectionValue === "true"
      ? batchDraftUsingCollectionValue(draft, card)
      : draft,
    generated: !saved,
    saleStrategyOptions,
    listingCostSafety: {
      enabled: preferences.listingCostSafetyEnabled,
      transactionFeePercent: preferences.listingTransactionFeePercent,
      transactionFixedFeeCents: preferences.listingTransactionFixedFeeCents,
      mailingCostCents: preferences.listingMailingCostCents,
      estimatedBuyerSalesTaxPercent: preferences.estimatedBuyerSalesTaxPercent,
    },
  });
});

app.delete("/api/collection/:collectionId/ebay-draft", async (request, response) => {
  try {
    const userId = request.cardPilotUser.id;
    const draft = await cloudServices.ebaySelling.draft(userId, request.params.collectionId);
    if (!draft || draft.status !== "draft") return response.status(404).json({ error: "No removable eBay draft was found." });
    if (draft.scheduleStatus === "scheduled" || draft.scheduleStatus === "processing") {
      return response.status(409).json({ error: "Cancel the scheduled publication before deleting this draft." });
    }
    if (draft.ebayOfferId) {
      const token = await ebaySellerAccessToken(userId);
      await ebaySelling.request(token, `/sell/inventory/v1/offer/${encodeURIComponent(draft.ebayOfferId)}`, { method: "DELETE" });
    }
    await cloudServices.ebaySelling.deleteDraft(userId, request.params.collectionId);
    response.status(204).end();
  } catch (error) {
    response.status(502).json({ error: error.message ?? "CardPilot could not delete this eBay draft." });
  }
});

app.get("/api/ebay/listing-queue", async (request, response) => {
  try {
    const userId = request.cardPilotUser.id;
    const [drafts, cards, sales, connection, preferences] = await Promise.all([
      cloudServices.ebaySelling.drafts(userId),
      collectionStore.list(userId),
      cloudServices.ebaySelling.sales(userId),
      cloudServices.ebaySelling.connection(userId),
      cloudServices.preferences.get(userId),
    ]);
    const saleByCollectionId = new Map(sales.map((sale) => [sale.collection_id, sale]));
    const cardById = new Map(cards.map((card) => [card.collectionId, card]));
    const engagement = await ebayEngagementForDrafts(userId, drafts, connection);
    const buyerShippingByPolicy = await buyerShippingForDrafts(userId, drafts);
    const trackedDrafts = await captureDueInterventionOutcomes(userId, drafts, engagement);
    let interventionLearning = { personal: [], community: [] };
    try { interventionLearning = await cloudServices.ebaySelling.interventionLearning(userId); }
    catch (error) { console.warn("Listing intervention learning was unavailable", error?.message ?? error); }
    const items = await Promise.all(trackedDrafts.map(async (draft) => {
      const card = cardById.get(draft.collectionId);
      if (!card) return null;
      const sale = saleByCollectionId.get(draft.collectionId);
      const listingEngagement = engagement.byListingId.get(String(draft.ebayListingId));
      let requirements = { missingAspects: [], checks: [], ready: false };
      let definitions = [];
      if (/^\d+$/.test(draft.categoryId) && ebayTaxonomy) {
        try {
          definitions = await ebayTaxonomy.itemAspects(draft.categoryId);
          requirements = listingReadiness(card, draft, definitions);
        }
        catch { requirements = listingReadiness(card, draft, []); }
      } else requirements = listingReadiness(card, draft, []);
      const health = draft.status === "published"
        ? listingHealth({
            card,
            draft,
            definitions,
            engagement: listingEngagement,
            backAvailable: Boolean(card.images.backUrl),
            rules: {
              lowImpressionDays: preferences.listingLowImpressionDays,
              lowImpressionCount: preferences.listingLowImpressionCount,
              ctrMinimumImpressions: preferences.listingCtrMinimumImpressions,
              lowCtrPercent: preferences.listingLowCtrPercent,
              viewsWithoutWatchers: preferences.listingViewsWithoutWatchers,
            },
          })
        : null;
      return {
        collectionId: card.collectionId,
        title: draft.title || card.title,
        priceCents: draft.priceCents,
        currency: draft.currency,
        buyerShippingCostCents: buyerShippingByPolicy.get(draft.fulfillmentPolicyId) ?? null,
        status: draft.status,
        scheduleStatus: draft.scheduleStatus,
        scheduledPublishAt: draft.scheduledPublishAt,
        desiredEndAt: draft.desiredEndAt,
        scheduleError: draft.scheduleError,
        ebayListingId: draft.ebayListingId,
        listingUrl: draft.ebayListingId ? `https://www.ebay.com/itm/${encodeURIComponent(draft.ebayListingId)}` : null,
        viewCount: listingEngagement?.viewCount ?? null,
        impressionCount: listingEngagement?.impressionCount ?? null,
        watcherCount: listingEngagement?.watcherCount ?? null,
        publishedAt: draft.publishedAt,
        endedAt: draft.endedAt,
        soldAt: draft.soldAt,
        soldAmountCents: draft.soldAmountCents,
        soldCurrency: draft.soldCurrency,
        paymentStatus: sale ? "PAID" : null,
        fulfillmentStatus: sale?.order_status ?? null,
        saleId: sale?.sale_id ?? null,
        shippingCarrierCode: sale?.shipping_carrier_code ?? null,
        trackingNumber: sale?.tracking_number ?? null,
        shippedAt: sale?.shipped_at ?? null,
        updatedAt: draft.updatedAt,
        automationStatus: draft.automationStatus ?? "preview",
        automationReason: draft.automationReason ?? null,
        automationUpdatedAt: draft.automationUpdatedAt ?? null,
        imageUrl: card.images.frontUrl,
        missingAspects: requirements.missingAspects,
        checks: requirements.checks,
        ready: requirements.ready,
        health,
        promotionRequested: draft.promoteListing === true,
        promotion: draft.promotion ?? null,
        interventionHistory: draft.interventionHistory ?? [],
      };
    }));
    response.json({
      environment: ebaySellEnvironment,
      productionPublishingEnabled: ebaySellEnvironment === "production",
      fulfillmentWriteAuthorized: String(connection?.scopes ?? "").split(/\s+/).includes("https://api.ebay.com/oauth/api_scope/sell.fulfillment"),
      analyticsAuthorized: engagement.analyticsAuthorized,
      marketingAuthorized: String(connection?.scopes ?? "").split(/\s+/).includes("https://api.ebay.com/oauth/api_scope/sell.marketing"),
      engagementUpdatedAt: engagement.viewsUpdatedAt ?? engagement.fetchedAt,
      interventionRules: {
        lowImpressionDays: preferences.listingLowImpressionDays,
        lowImpressionCount: preferences.listingLowImpressionCount,
        ctrMinimumImpressions: preferences.listingCtrMinimumImpressions,
        lowCtrPercent: preferences.listingLowCtrPercent,
        viewsWithoutWatchers: preferences.listingViewsWithoutWatchers,
        exactPriceUndercutCents: preferences.exactPriceUndercutCents,
      },
      interventionLearning,
      items: items.filter(Boolean),
    });
  } catch (error) {
    response.status(500).json({ error: error.message ?? "CardPilot could not load the listing queue." });
  }
});

app.put("/api/collection/:collectionId/ebay-draft", async (request, response) => {
  try {
    const card = await collectionStore.get(collectionUserId(request), request.params.collectionId);
    if (!card) return response.status(404).json({ error: "That saved card was not found." });
    const draft = await cloudServices.ebaySelling.saveDraft(
      request.cardPilotUser.id,
      card.collectionId,
      request.body,
      ebaySellEnvironment,
    );
    const preferences = await cloudServices.preferences.get(request.cardPilotUser.id);
    await cloudServices.preferences.update(request.cardPilotUser.id, {
      ...preferences,
      ebaySellingDefaults: {
        ...preferences.ebaySellingDefaults,
        merchantLocationKey: draft.merchantLocationKey,
        fulfillmentPolicyId: draft.fulfillmentPolicyId,
        paymentPolicyId: draft.paymentPolicyId,
        returnPolicyId: draft.returnPolicyId,
      },
    });
    response.json({ draft });
  } catch (error) {
    response.status(error instanceof ZodError ? 400 : 500).json({ error: "CardPilot could not save this eBay draft." });
  }
});

async function ebaySellerAccessToken(userId) {
  if (!ebaySelling || !cloudServices) throw new Error("eBay selling is not configured.");
  const connection = await cloudServices.ebaySelling.connection(userId);
  if (!connection) throw new Error("Connect an eBay seller account first.");
  if (connection.environment !== ebaySellEnvironment) throw new Error(`Reconnect your eBay ${ebaySellEnvironment} seller account before continuing.`);
  const refreshToken = decryptSellerToken(connection.encrypted_refresh_token, process.env.EBAY_TOKEN_ENCRYPTION_KEY);
  return (await ebaySelling.refresh(refreshToken, connection.scopes || undefined)).access_token;
}

async function listingBuyerShippingCents(token, fulfillmentPolicyId) {
  if (!fulfillmentPolicyId) return 0;
  const policy = await ebaySelling.request(token, `/sell/account/v1/fulfillment_policy/${encodeURIComponent(fulfillmentPolicyId)}`);
  return fulfillmentBuyerShippingCents(policy) ?? 0;
}

async function assertListingCostSafety(userId, draft, token, buyerShippingCents = null) {
  const preferences = await cloudServices.preferences.get(userId);
  if (!preferences.listingCostSafetyEnabled) return null;
  const shipping = buyerShippingCents ?? await listingBuyerShippingCents(token, draft.fulfillmentPolicyId);
  const estimate = listingEconomicsFromPreferences(draft, preferences, shipping);
  if (!estimate.safe) {
    const loss = Math.abs(estimate.netProceedsCents);
    const error = new Error(`Your “Do not sell at a loss” safety setting blocked this price. Estimated costs exceed the sale proceeds by $${(loss / 100).toFixed(2)}.`);
    error.status = 409;
    throw error;
  }
  return estimate;
}

async function syncCollectionValueToListing(userId, card, priceCents, currency = "USD") {
  if (!card || !Number.isInteger(priceCents) || priceCents < 0) return;
  const converted = await usdCurrencyConverter.convert(priceCents / 100, currency);
  if (!converted) return;
  return collectionStore.updateConfirmedValuation(userId, card.collectionId, {
    amountCents: Math.round(Number(converted.value) * 100),
    currency: "USD",
    confidence: "high",
    method: "active_listing",
    userAdjusted: false,
  });
}

const buyerShippingPolicyCache = new Map();
async function buyerShippingForDrafts(userId, drafts) {
  const policyIds = [...new Set(drafts
    .filter((draft) => draft.status === "published" && draft.fulfillmentPolicyId)
    .map((draft) => draft.fulfillmentPolicyId))];
  if (!policyIds.length) return new Map();
  try {
    const token = await ebaySellerAccessToken(userId);
    const entries = await Promise.all(policyIds.map(async (policyId) => {
      const key = `${userId}:${policyId}`;
      const cached = buyerShippingPolicyCache.get(key);
      if (cached && cached.expiresAt > Date.now()) return [policyId, cached.amountCents];
      const policy = await ebaySelling.request(token, `/sell/account/v1/fulfillment_policy/${encodeURIComponent(policyId)}`);
      const amountCents = fulfillmentBuyerShippingCents(policy);
      buyerShippingPolicyCache.set(key, { amountCents, expiresAt: Date.now() + 10 * 60 * 1000 });
      return [policyId, amountCents];
    }));
    return new Map(entries);
  } catch (error) {
    console.warn("Buyer shipping charges could not be loaded", error?.message ?? error);
    return new Map();
  }
}

async function ebayEngagementForDrafts(userId, drafts, existingConnection = null) {
  const connection = existingConnection ?? await cloudServices?.ebaySelling.connection(userId);
  const analyticsAuthorized = Boolean(
    connection?.environment === ebaySellEnvironment &&
    String(connection?.scopes ?? "").split(/\s+/).includes(EBAY_ANALYTICS_SCOPE),
  );
  const empty = {
    byListingId: new Map(),
    activeListingsById: new Map(),
    analyticsAuthorized,
    viewsUpdatedAt: null,
    fetchedAt: null,
  };
  const active = drafts
    .filter((draft) => draft.status === "published" && draft.ebayListingId)
    .map((draft) => ({ listingId: draft.ebayListingId, publishedAt: draft.publishedAt }));
  if (!ebayListingEngagement || !connection || connection.environment !== ebaySellEnvironment || !active.length) {
    return empty;
  }
  try {
    return await ebayListingEngagement.snapshot({
      userId,
      listings: active,
      analyticsAuthorized,
      environment: ebaySellEnvironment,
      accessToken: () => ebaySellerAccessToken(userId),
    });
  } catch (error) {
    console.warn("eBay listing engagement was unavailable", error?.message ?? error);
    return empty;
  }
}

async function reconcileActiveEbayPrices(userId, cards, drafts, activeListingsById) {
  if (!(activeListingsById instanceof Map) || !activeListingsById.size) return { cards, drafts };
  const cardsById = new Map(cards.map((card) => [card.collectionId, card]));
  const updatedCards = new Map();
  const updatedDrafts = new Map();
  await Promise.all(drafts.map(async (draft) => {
    if (draft.status !== "published" || draft.listingFormat !== "FIXED_PRICE" || !draft.ebayListingId) return;
    const live = activeListingsById.get(String(draft.ebayListingId));
    if (!Number.isInteger(live?.priceCents) || live.priceCents < 1) return;
    const card = cardsById.get(draft.collectionId);
    if (!card) return;
    const converted = await usdCurrencyConverter.convert(
      live.priceCents / 100,
      live.currency || draft.currency,
    );
    if (!converted) return;
    const livePriceCents = Math.round(Number(converted.value) * 100);
    const currency = "USD";
    try {
      if (draft.priceCents !== livePriceCents || draft.currency !== currency) {
        updatedDrafts.set(draft.collectionId, await cloudServices.ebaySelling.saveDraft(
          userId,
          draft.collectionId,
          { ...editableEbayDraft(draft), priceCents: livePriceCents, currency },
          ebaySellEnvironment,
        ));
      }
      const valuation = card.confirmedValuation;
      if (shouldSyncCollectionValue(draft) &&
        (valuation?.amountCents !== livePriceCents || valuation?.currency !== currency ||
        valuation?.method !== "active_listing" || valuation?.userAdjusted)) {
        const updated = await syncCollectionValueToListing(userId, card, livePriceCents, currency);
        if (updated) updatedCards.set(card.collectionId, updated);
      }
    } catch (error) {
      console.warn("Live eBay listing price could not be reconciled", {
        collectionId: draft.collectionId,
        listingId: draft.ebayListingId,
        error: error?.message ?? error,
      });
    }
  }));
  return {
    cards: cards.map((card) => updatedCards.get(card.collectionId) ?? card),
    drafts: drafts.map((draft) => updatedDrafts.get(draft.collectionId) ?? draft),
  };
}
function ebayListingImageUrls(userId, card, draft, availableImages) {
  if (ebaySellEnvironment !== "production") {
    return draft.listingImages.map((side) => availableImages[side]?.signedUrl).filter(Boolean);
  }
  if (!cloudConfiguration.appOrigin?.startsWith("https://")) {
    throw new Error("APP_ORIGIN must be an HTTPS address before publishing to eBay Production.");
  }
  return draft.listingImages.filter((side) => availableImages[side]?.signedUrl).map((side) => {
    const token = encryptSellerToken(JSON.stringify({ userId, collectionId: card.collectionId, side }), process.env.EBAY_TOKEN_ENCRYPTION_KEY);
    const url = new URL(`/api/ebay/listing-image/${token}`, cloudConfiguration.appOrigin).toString();
    if (url.length > 500) throw new Error("CardPilot could not create an eBay-compatible picture URL.");
    return url;
  });
}

async function publishEbayListing(userId, collectionId) {
    const card = await collectionStore.get(userId, collectionId);
    const saved = card && await cloudServices.ebaySelling.draft(userId, card.collectionId);
    if (!card || !saved) throw new Error("Save the listing draft first.");
    const preferences = await cloudServices.preferences.get(userId);
    if (saved.status === "sold") throw new Error("This card is marked sold. Create a separate collection record before intentionally listing another copy.");
    if (saved.status === "ended") throw new Error("This listing has ended. Create a new eBay draft before relisting the card.");
    let draft = editableEbayDraft(saved);
    const minimumListingPriceCents = effectiveListingFloor(card, preferences);
    if (
      draft.listingFormat === "FIXED_PRICE" &&
      draft.priceCents < minimumListingPriceCents
    ) {
      throw new Error(
        `The minimum allowed listing price is $${(minimumListingPriceCents / 100).toFixed(2)}. Raise the Buy It Now price before publishing.`,
      );
    }
    if ([draft.categoryId, draft.merchantLocationKey, draft.fulfillmentPolicyId, draft.paymentPolicyId, draft.returnPolicyId].some((value) => !value)) {
      throw new Error("Category, location, and all three eBay policies are required.");
    }
    if (ebayTaxonomy) {
      const requirements = listingReadiness(card, draft, await ebayTaxonomy.itemAspects(draft.categoryId));
      if (requirements.missingAspects.length) {
        throw new Error(`Complete the required eBay item specifics: ${requirements.missingAspects.join(", ")}.`);
      }
      draft = { ...draft, aspects: requirements.aspects };
    }
    const token = await ebaySellerAccessToken(userId);
    await assertListingCostSafety(userId, draft, token);
    const sku = `cardpilot-${card.collectionId}`;
    const [front, back] = await Promise.all([
      collectionStore.image(userId, card.collectionId, "front"),
      collectionStore.image(userId, card.collectionId, "back"),
    ]);
    const availableImages = { front, back };
    const imageUrls = ebayListingImageUrls(userId, card, draft, availableImages);
    const inventoryCondition = inventoryConditionForCard({
      categoryId: draft.categoryId,
      isGraded: card.grading?.isGraded,
      condition: draft.condition,
    });
    await ebaySelling.request(token, `/sell/inventory/v1/inventory_item/${encodeURIComponent(sku)}`, {
      method: "PUT",
      body: {
        availability: { shipToLocationAvailability: { quantity: 1 } },
        ...inventoryCondition,
        conditionDescription: draft.conditionDescription,
        product: { title: draft.title, description: draft.description, aspects: draft.aspects, imageUrls },
      },
    });
    const offerBody = { sku, marketplaceId: ebayMarketplaceId, format: draft.listingFormat,
        availableQuantity: 1, categoryId: draft.categoryId,
        merchantLocationKey: draft.merchantLocationKey,
        listingDuration: draft.listingFormat === "AUCTION" ? `DAYS_${draft.auctionDurationDays}` : "GTC",
        listingPolicies: { fulfillmentPolicyId: draft.fulfillmentPolicyId,
          paymentPolicyId: draft.paymentPolicyId, returnPolicyId: draft.returnPolicyId },
        pricingSummary: draft.listingFormat === "AUCTION" ? {
          auctionStartPrice: { value: (draft.auctionStartPriceCents / 100).toFixed(2), currency: draft.currency },
          ...(draft.auctionReservePriceCents > 0 ? { auctionReservePrice: { value: (draft.auctionReservePriceCents / 100).toFixed(2), currency: draft.currency } } : {}),
        } : { price: { value: (draft.priceCents / 100).toFixed(2), currency: draft.currency } } };
    let offerId = saved.ebayOfferId;
    if (!offerId) {
      try {
        offerId = (await ebaySelling.request(token, "/sell/inventory/v1/offer", {
          method: "POST", body: offerBody,
        })).offerId;
      } catch (error) {
        offerId = duplicateOfferId(error);
        if (!offerId) throw error;
      }
    }
    const existingOffer = await ebaySelling.request(token, `/sell/inventory/v1/offer/${encodeURIComponent(offerId)}`);
    if (existingOffer.status === "PUBLISHED" && existingOffer.listing?.listingId) {
      return cloudServices.ebaySelling.markPublished(userId, card.collectionId, {
        offerId, listingId: existingOffer.listing.listingId,
      });
    }
    if (existingOffer.status !== "UNPUBLISHED") throw new Error(`eBay offer ${offerId} is not available for publication.`);
    await ebaySelling.request(token, `/sell/inventory/v1/offer/${encodeURIComponent(offerId)}`, {
      method: "PUT", body: offerBody,
    });
    await cloudServices.ebaySelling.markOfferCreated(userId, card.collectionId, offerId);
    const published = await ebaySelling.request(token, `/sell/inventory/v1/offer/${encodeURIComponent(offerId)}/publish`, { method: "POST" });
    const result = await cloudServices.ebaySelling.markPublished(userId, card.collectionId, {
      offerId, listingId: published.listingId,
    });
    if (shouldSyncCollectionValue(draft)) {
      await syncCollectionValueToListing(userId, card, draft.listingFormat === "AUCTION" ? draft.auctionStartPriceCents : draft.priceCents, draft.currency);
    }
    if (!draft.promoteListing) return result;
    try {
      const promotion = await promoteEbayListing(token, published.listingId, card.collectionId, draft.promotionAdRatePercent);
      const promotedDraft = await cloudServices.ebaySelling.saveDraft(
        userId,
        card.collectionId,
        { ...draft, promotion },
        ebaySellEnvironment,
      );
      return { ...promotedDraft, promotion };
    } catch (error) {
      const promotion = {
          status: "failed",
          error: error.message ?? "The listing is live, but eBay could not promote it.",
      };
      const promotionFailedDraft = await cloudServices.ebaySelling.saveDraft(
        userId,
        card.collectionId,
        { ...draft, promotion },
        ebaySellEnvironment,
      );
      return { ...promotionFailedDraft, promotion };
    }
}

async function promoteEbayListing(token, listingId, collectionId, adRatePercent) {
  const campaignName = `CardPilot ${collectionId}`.slice(0, 80);
  let campaignId = null;
  try {
    const existing = await ebaySelling.request(
      token,
      `/sell/marketing/v1/ad_campaign/get_campaign_by_name?campaign_name=${encodeURIComponent(campaignName)}`,
    );
    campaignId = existing?.campaignId ?? existing?.campaign?.campaignId ?? null;
  } catch (error) {
    if (error.status !== 404) throw error;
  }
  if (!campaignId) {
    const created = await ebaySelling.request(token, "/sell/marketing/v1/ad_campaign", {
      method: "POST",
      body: {
        campaignName,
        startDate: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
        fundingStrategy: {
          fundingModel: "COST_PER_SALE",
          adRateStrategy: "FIXED",
          bidPercentage: Number(adRatePercent).toFixed(1),
        },
        marketplaceId: ebayMarketplaceId,
      },
    });
    campaignId = created?.campaignId ?? created?.location?.split("/").filter(Boolean).at(-1) ?? null;
  }
  if (!campaignId) throw new Error("eBay created the promotion campaign but did not return its ID.");
  const ad = await ebaySelling.request(
    token,
    `/sell/marketing/v1/ad_campaign/${encodeURIComponent(campaignId)}/ad`,
    {
      method: "POST",
      body: {
        listingId: String(listingId),
        bidPercentage: Number(adRatePercent).toFixed(1),
      },
    },
  );
  return {
    status: "promoted",
    campaignId,
    adId: ad?.adId ?? ad?.location?.split("/").filter(Boolean).at(-1) ?? null,
    adRatePercent: Number(adRatePercent),
  };
}

const EbayActiveOptimizationSchema = z.object({
  collectionIds: z.array(z.string().min(1).max(100)).min(1).max(500),
  promoteListings: z.boolean().default(false),
  promotionAdRatePercent: z.number().min(1).max(100).default(2),
  confirmation: z.literal("OPTIMIZE_ACTIVE_LISTINGS"),
}).strict();

async function optimizeActiveEbayListing(
  userId,
  collectionId,
  { promoteListings, promotionAdRatePercent, token, engagement, source = "manual" },
) {
  const card = await collectionStore.get(userId, collectionId);
  const saved = card && await cloudServices.ebaySelling.draft(userId, collectionId);
  if (!card || !saved?.ebayOfferId || !saved?.ebayListingId || saved.status !== "published") {
    throw new Error("No active CardPilot eBay listing was found.");
  }
  const definitions = /^\d+$/.test(saved.categoryId) && ebayTaxonomy
    ? await ebayTaxonomy.itemAspects(saved.categoryId)
    : [];
  const [front, back] = await Promise.all([
    collectionStore.image(userId, collectionId, "front"),
    collectionStore.image(userId, collectionId, "back"),
  ]);
  if (!front) throw new Error("The saved front image is unavailable.");
  const previousDraft = editableEbayDraft(saved);
  const optimized = optimizedListingDetails(card, previousDraft, definitions, {
    backAvailable: Boolean(back),
  });
  const nextDraft = {
    ...previousDraft,
    title: optimized.title,
    aspects: optimized.aspects,
    listingImages: optimized.listingImages,
    promoteListing: promoteListings || previousDraft.promoteListing,
    promotionAdRatePercent: promoteListings
      ? promotionAdRatePercent
      : previousDraft.promotionAdRatePercent,
  };
  const savedNextDraft = await cloudServices.ebaySelling.saveDraft(
    userId,
    collectionId,
    nextDraft,
    ebaySellEnvironment,
  );
  const imageUrls = ebayListingImageUrls(
    userId,
    card,
    savedNextDraft,
    { front, back },
  );
  const sku = `cardpilot-${card.collectionId}`;
  const inventoryCondition = inventoryConditionForCard({
    categoryId: nextDraft.categoryId,
    isGraded: card.grading?.isGraded,
    condition: nextDraft.condition,
  });
  try {
    await ebaySelling.request(
      token,
      `/sell/inventory/v1/inventory_item/${encodeURIComponent(sku)}`,
      {
        method: "PUT",
        body: {
          availability: { shipToLocationAvailability: { quantity: 1 } },
          ...inventoryCondition,
          conditionDescription: nextDraft.conditionDescription,
          product: {
            title: nextDraft.title,
            description: nextDraft.description,
            aspects: nextDraft.aspects,
            imageUrls,
          },
        },
      },
    );
  } catch (error) {
    await cloudServices.ebaySelling.saveDraft(
      userId,
      collectionId,
      previousDraft,
      ebaySellEnvironment,
    );
    throw error;
  }
  let promotion = previousDraft.promotion ?? null;
  if (promoteListings && promotion?.status !== "promoted") {
    try {
      promotion = await promoteEbayListing(
        token,
        saved.ebayListingId,
        collectionId,
        promotionAdRatePercent,
      );
    } catch (error) {
      promotion = {
        status: "failed",
        error: error.message ?? "The listing details were improved, but eBay could not promote it.",
        adRatePercent: promotionAdRatePercent,
      };
    }
  }
  const interventionAt = new Date().toISOString();
  let interventionHistory = previousDraft.interventionHistory ?? [];
  const contentChanges = [
    optimized.changes.title ? "title" : null,
    ...optimized.changes.aspects.map((name) => `item specific: ${name}`),
    optimized.changes.addBackImage ? "back photo" : null,
  ].filter(Boolean);
  if (contentChanges.length) {
    interventionHistory = appendIntervention({ interventionHistory }, {
      id: randomUUID(),
      type: "listing_optimization",
      source,
      createdAt: interventionAt,
      summary: `Updated ${contentChanges.join(", ")}.`,
      before: interventionMetrics(engagement, previousDraft),
      change: { contentChanges },
      outcomes: [],
    });
  }
  if (promoteListings && promotion?.status === "promoted" && previousDraft.promotion?.status !== "promoted") {
    interventionHistory = appendIntervention({ interventionHistory }, {
      id: randomUUID(),
      type: "promotion",
      source,
      createdAt: interventionAt,
      summary: `Added eBay promotion at ${promotionAdRatePercent}%.`,
      before: interventionMetrics(engagement, previousDraft),
      change: { promotionAdRatePercent },
      outcomes: [],
    });
  }
  const finalDraft = await cloudServices.ebaySelling.saveDraft(
    userId,
    collectionId,
    { ...nextDraft, promotion, interventionHistory },
    ebaySellEnvironment,
  );
  return {
    collectionId,
    listingId: saved.ebayListingId,
    title: finalDraft.title,
    changes: optimized.changes,
    promotion,
  };
}

app.post("/api/ebay/listings/optimize", async (request, response) => {
  try {
    const input = EbayActiveOptimizationSchema.parse(request.body);
    const userId = request.cardPilotUser.id;
    if (input.promoteListings) {
      const connection = await cloudServices.ebaySelling.connection(userId);
      const marketingAuthorized = String(connection?.scopes ?? "")
        .split(/\s+/)
        .includes("https://api.ebay.com/oauth/api_scope/sell.marketing");
      if (!marketingAuthorized) {
        return response.status(409).json({
          error: "Reconnect eBay permissions before promoting active listings.",
        });
      }
    }
    const token = await ebaySellerAccessToken(userId);
    const allDrafts = await cloudServices.ebaySelling.drafts(userId);
    const connection = await cloudServices.ebaySelling.connection(userId);
    const listingEngagement = await ebayEngagementForDrafts(userId, allDrafts, connection);
    const results = [];
    for (const collectionId of [...new Set(input.collectionIds)]) {
      try {
        results.push({
          ok: true,
          ...(await optimizeActiveEbayListing(userId, collectionId, {
            ...input,
            token,
            engagement: listingEngagement.byListingId.get(String(
              allDrafts.find((draft) => draft.collectionId === collectionId)?.ebayListingId,
            )),
          })),
        });
      } catch (error) {
        results.push({
          ok: false,
          collectionId,
          error: error.message ?? "The active listing could not be optimized.",
        });
      }
    }
    const updated = results.filter((result) => result.ok).length;
    response.status(updated ? 200 : 502).json({
      requested: results.length,
      updated,
      failed: results.length - updated,
      results,
    });
  } catch (error) {
    response.status(error instanceof ZodError ? 400 : 502).json({
      error: error instanceof ZodError
        ? "Choose active listings and explicitly confirm the optimization."
        : error.message ?? "CardPilot could not optimize the active listings.",
    });
  }
});

const EbayPricePositioningSchema = z.object({
  collectionIds: z.array(z.string().min(1).max(100)).min(1).max(100),
}).strict();

const EbayApplyPositioningSchema = z.object({
  changes: z.array(z.object({
    collectionId: z.string().min(1).max(100),
    expectedCurrentPriceCents: z.number().int().min(1).max(100_000_000),
    proposedPriceCents: z.number().int().min(1).max(100_000_000),
    expectedShippingCostCents: z.number().int().min(0).max(10_000),
    shippingCostCents: z.number().int().min(0).max(10_000).optional(),
    shippingService: z.enum(["STANDARD_ENVELOPE", "GROUND", "PRIORITY"]).optional(),
  }).strict().superRefine((change, context) => {
    if ((change.shippingCostCents === undefined) !== (change.shippingService === undefined)) {
      context.addIssue({ code: "custom", path: ["shippingCostCents"], message: "Choose both a shipping charge and shipping method." });
    }
  })).min(1).max(500),
  confirmation: z.literal("APPLY_EXACT_DELIVERED_PRICE_CHANGES"),
}).strict();

function interventionMetrics(engagement = {}, draft = {}) {
  const impressions = Number.isFinite(Number(engagement?.impressionCount)) ? Number(engagement.impressionCount) : null;
  const views = Number.isFinite(Number(engagement?.viewCount)) ? Number(engagement.viewCount) : null;
  return {
    priceCents: Number(draft.priceCents) || null,
    impressionCount: impressions,
    viewCount: views,
    watcherCount: Number.isFinite(Number(engagement?.watcherCount)) ? Number(engagement.watcherCount) : null,
    clickThroughRate: impressions && views !== null ? views / impressions : null,
    status: draft.status ?? null,
    soldAmountCents: draft.soldAmountCents ?? null,
  };
}

function appendIntervention(draft, entry) {
  return [...(draft.interventionHistory ?? []), entry].slice(-100);
}

async function captureDueInterventionOutcomes(userId, drafts, engagement, now = Date.now()) {
  return Promise.all(drafts.map(async (saved) => {
    if (!(saved.interventionHistory?.length)) return saved;
    let changed = false;
    const outcomesFor = interventionMetrics(
      engagement.byListingId.get(String(saved.ebayListingId)),
      saved,
    );
    const history = saved.interventionHistory.map((entry) => {
      const elapsedDays = (now - Date.parse(entry.createdAt)) / 86_400_000;
      const outcomes = [...(entry.outcomes ?? [])];
      for (const days of [3, 7, 14]) {
        if (elapsedDays < days || outcomes.some((outcome) => outcome.days === days)) continue;
        outcomes.push({ days, capturedAt: new Date(now).toISOString(), metrics: outcomesFor });
        changed = true;
      }
      return { ...entry, outcomes };
    });
    if (!changed) return saved;
    try {
      const updated = await cloudServices.ebaySelling.saveDraft(userId, saved.collectionId, {
        ...editableEbayDraft(saved),
        interventionHistory: history,
      }, ebaySellEnvironment);
      return updated;
    } catch (error) {
      console.warn("Listing intervention outcome could not be recorded", error?.message ?? error);
      return saved;
    }
  }));
}

async function positioningForActiveListing(userId, card, draft, preferences, token, policyCache = new Map()) {
  if (!activeMarket) throw new Error("Active eBay market search is unavailable.");
  if (!draft?.ebayListingId || !draft?.ebayOfferId || draft.status !== "published" || draft.listingFormat !== "FIXED_PRICE") {
    throw new Error("An active Buy It Now CardPilot listing is required.");
  }
  let policyPromise = policyCache.get(draft.fulfillmentPolicyId);
  if (!policyPromise) {
    policyPromise = ebaySelling.request(token, `/sell/account/v1/fulfillment_policy/${encodeURIComponent(draft.fulfillmentPolicyId)}`);
    policyCache.set(draft.fulfillmentPolicyId, policyPromise);
  }
  const policy = await policyPromise;
  const ownShippingCostCents = fulfillmentBuyerShippingCents(policy);
  if (ownShippingCostCents === null) throw new Error("CardPilot could not determine the buyer-paid shipping charge for this listing.");
  const marketIdentity = await marketIdentityContext(userId, card);
  let learnedIds = [];
  try {
    learnedIds = (await cloudServices.marketFeedback?.learnedExclusions({
      userId,
      collectionId: card.collectionId,
      source: "active_market",
      targetTitle: card.title,
    }))?.ids ?? [];
  } catch { /* pricing can continue without learned exclusions */ }
  const snapshot = await activeMarket.snapshot(card.fields, {
    confirmedReferenceItemId: card.ebayReference?.itemId ?? null,
    grading: card.grading,
    valuationProfile: card.valuationProfile,
    excludedObservationIds: learnedIds,
    ...marketIdentity,
  });
  const position = deliveredPricePosition({
    snapshot,
    grading: card.grading,
    ownListingId: draft.ebayListingId,
    currentItemPriceCents: draft.priceCents,
    ownShippingCostCents,
    minimumPriceCents: Math.max(
      preferences.autopilotMinimumPriceCents,
      effectiveListingFloor(card, preferences),
    ),
    undercutCents: preferences.exactPriceUndercutCents,
    currency: draft.currency,
  });
  if (!position) throw new Error("No compatible exact-card active listing with a delivered price was found.");
  const activeOnlyRecommendation = buildValuationRecommendation({
    activeSnapshot: snapshot,
    grading: card.grading,
  });
  const profitability = listingProfitabilityAtTargets({
    draft,
    preferences,
    buyerShippingCents: ownShippingCostCents,
    marketMinimumBuyerTotalCents:
      position.lowestCompetitorDeliveredPriceCents - position.undercutCents,
    saleStrategyOptions: activeOnlyRecommendation.saleStrategyOptions,
  });
  return {
    collectionId: card.collectionId,
    title: draft.title || card.title,
    listingId: draft.ebayListingId,
    ownShippingService: fulfillmentShippingService(policy),
    profitability,
    ...position,
  };
}

app.post("/api/ebay/listings/price-positioning", async (request, response) => {
  try {
    const input = EbayPricePositioningSchema.parse(request.body);
    const userId = request.cardPilotUser.id;
    const preferences = await cloudServices.preferences.get(userId);
    const token = await ebaySellerAccessToken(userId);
    const policyCache = new Map();
    const results = [];
    for (const collectionId of [...new Set(input.collectionIds)]) {
      try {
        const [card, draft] = await Promise.all([
          collectionStore.get(userId, collectionId),
          cloudServices.ebaySelling.draft(userId, collectionId),
        ]);
        if (!card) throw new Error("The saved card was not found.");
        results.push({ ok: true, ...(await positioningForActiveListing(userId, card, draft, preferences, token, policyCache)) });
      } catch (error) {
        results.push({ ok: false, collectionId, error: error.message ?? "Price positioning could not be calculated." });
      }
    }
    response.json({
      undercutCents: preferences.exactPriceUndercutCents,
      minimumPriceCents: Math.max(
        preferences.autopilotMinimumPriceCents,
        accountListingFloor(preferences) ?? 1,
      ),
      results,
    });
  } catch (error) {
    response.status(error instanceof ZodError ? 400 : 502).json({ error: error.message ?? "CardPilot could not compare delivered prices." });
  }
});

app.post("/api/ebay/listings/apply-price-positioning", async (request, response) => {
  try {
    const input = EbayApplyPositioningSchema.parse(request.body);
    const userId = request.cardPilotUser.id;
    const preferences = await cloudServices.preferences.get(userId);
    const token = await ebaySellerAccessToken(userId);
    const policyCache = new Map();
    const drafts = await cloudServices.ebaySelling.drafts(userId);
    const connection = await cloudServices.ebaySelling.connection(userId);
    const engagement = await ebayEngagementForDrafts(userId, drafts, connection);
    const results = [];
    for (const requested of input.changes) {
      try {
        const [card, saved] = await Promise.all([
          collectionStore.get(userId, requested.collectionId),
          cloudServices.ebaySelling.draft(userId, requested.collectionId),
        ]);
        if (!card || !saved) throw new Error("The active listing was not found.");
        if (saved.priceCents !== requested.expectedCurrentPriceCents) throw new Error("The live price changed after this review. Check its position again.");
        const position = await positioningForActiveListing(userId, card, saved, preferences, token, policyCache);
        if (position.ownShippingCostCents !== requested.expectedShippingCostCents) {
          throw new Error("The live shipping charge changed after this review. Check its position again.");
        }
        if (!position.safeToReprice) throw new Error("The exact-card evidence is not strong enough for a live price change.");
        const requestedShippingChange = requested.shippingCostCents !== undefined;
        const nextShippingCostCents = requested.shippingCostCents ?? position.ownShippingCostCents;
        const exactTargetItemPriceCents = position.lowestCompetitorDeliveredPriceCents - position.undercutCents - nextShippingCostCents;
        if (exactTargetItemPriceCents < position.minimumPriceCents) {
          throw new Error("Your account minimum prevents the requested exact delivered-price position.");
        }
        const nextShippingService = requestedShippingChange
          ? requested.shippingService
          : position.ownShippingService;
        if (nextShippingService === "STANDARD_ENVELOPE" && exactTargetItemPriceCents >= 2_000) {
          throw new Error("eBay Standard Envelope requires an eligible item price below $20.");
        }
        await assertListingCostSafety(userId, {
          ...editableEbayDraft(saved),
          priceCents: exactTargetItemPriceCents,
          fulfillmentPolicyId: saved.fulfillmentPolicyId,
        }, token, nextShippingCostCents);
        if (position.currentDeliveredPriceCents === position.lowestCompetitorDeliveredPriceCents - position.undercutCents ||
          exactTargetItemPriceCents !== requested.proposedPriceCents) {
          throw new Error("The market position changed after this review. Check it again before applying.");
        }
        let nextFulfillmentPolicyId = saved.fulfillmentPolicyId;
        if (requestedShippingChange) {
          const { policy } = await ensureEbayShippingPolicy(token, nextShippingCostCents, requested.shippingService);
          nextFulfillmentPolicyId = policy.id;
          await ebaySelling.request(token, `/sell/inventory/v1/offer/${encodeURIComponent(saved.ebayOfferId)}`, {
            method: "PUT",
            body: {
              sku: `cardpilot-${card.collectionId}`,
              marketplaceId: ebayMarketplaceId,
              format: saved.listingFormat,
              availableQuantity: 1,
              categoryId: saved.categoryId,
              merchantLocationKey: saved.merchantLocationKey,
              listingDuration: "GTC",
              listingPolicies: {
                fulfillmentPolicyId: nextFulfillmentPolicyId,
                paymentPolicyId: saved.paymentPolicyId,
                returnPolicyId: saved.returnPolicyId,
              },
              pricingSummary: { price: { value: (exactTargetItemPriceCents / 100).toFixed(2), currency: saved.currency } },
            },
          });
        } else {
          const bulkResult = await ebaySelling.request(token, "/sell/inventory/v1/bulk_update_price_quantity", {
            method: "POST",
            body: { requests: [{
              sku: `cardpilot-${card.collectionId}`,
              shipToLocationAvailability: { quantity: 1 },
              offers: [{
                offerId: saved.ebayOfferId,
                availableQuantity: 1,
                price: { value: (exactTargetItemPriceCents / 100).toFixed(2), currency: saved.currency },
              }],
            }] },
          });
          const failed = bulkResult?.responses?.find((item) => Number(item.statusCode) >= 300 || item.errors?.length);
          if (failed) throw new Error(failed.errors?.[0]?.message ?? "eBay could not apply the delivered-price change.");
        }
        const now = new Date().toISOString();
        const editable = editableEbayDraft(saved);
        const before = interventionMetrics(engagement.byListingId.get(String(saved.ebayListingId)), saved);
        await cloudServices.ebaySelling.saveDraft(userId, card.collectionId, {
          ...editable,
          priceCents: exactTargetItemPriceCents,
          fulfillmentPolicyId: nextFulfillmentPolicyId,
          automationRepricedAt: now,
          automationReason: `Buyer total positioned ${position.undercutCents} cents below the lowest exact match${requestedShippingChange ? ", including the confirmed shipping change" : ""}.`,
          automationUpdatedAt: now,
          interventionHistory: appendIntervention(editable, {
            id: randomUUID(),
            type: "price_undercut",
            source: "manual",
            createdAt: now,
            summary: `Changed item price from $${(saved.priceCents / 100).toFixed(2)} to $${(exactTargetItemPriceCents / 100).toFixed(2)}${requestedShippingChange ? ` and shipping from $${(position.ownShippingCostCents / 100).toFixed(2)} to $${(nextShippingCostCents / 100).toFixed(2)}` : ""}.`,
            before,
            change: {
              previousPriceCents: saved.priceCents,
              priceCents: exactTargetItemPriceCents,
              lowestCompetitorDeliveredPriceCents: position.lowestCompetitorDeliveredPriceCents,
              previousShippingCostCents: position.ownShippingCostCents,
              shippingCostCents: nextShippingCostCents,
              shippingService: requested.shippingService ?? position.ownShippingService,
              undercutCents: position.undercutCents,
              exactMatchCount: position.exactMatchCount,
              confidence: position.confidence,
            },
            outcomes: [],
          }),
        }, ebaySellEnvironment);
        if (shouldSyncCollectionValue(saved)) {
          await syncCollectionValueToListing(userId, card, exactTargetItemPriceCents, saved.currency);
        }
        results.push({ ok: true, collectionId: card.collectionId, previousPriceCents: saved.priceCents, priceCents: exactTargetItemPriceCents, shippingCostCents: nextShippingCostCents });
      } catch (error) {
        results.push({ ok: false, collectionId: requested.collectionId, error: error.message ?? "The price could not be changed." });
      }
    }
    response.status(results.some((result) => result.ok) ? 200 : 502).json({
      updated: results.filter((result) => result.ok).length,
      failed: results.filter((result) => !result.ok).length,
      results,
    });
  } catch (error) {
    response.status(error instanceof ZodError ? 400 : 502).json({ error: error.message ?? "CardPilot could not apply delivered-price changes." });
  }
});

app.post("/api/collection/:collectionId/ebay-publish", async (request, response) => {
  if (request.body?.confirmation !== "PUBLISH") {
    return response.status(400).json({ error: "Explicit publication confirmation is required." });
  }
  try {
    response.json({ draft: await publishEbayListing(request.cardPilotUser.id, request.params.collectionId) });
  } catch (error) {
    console.error("eBay listing publication failed", { status: error?.status, code: error?.code });
    response.status(error.status ?? (error instanceof ZodError ? 400 : 502)).json({ error: error.message ?? "eBay could not publish this listing." });
  }
});

const EbayScheduleSchema = z.object({
  confirmation: z.literal("SCHEDULE"),
  desiredEndAt: z.string().datetime(),
}).strict();

app.post("/api/collection/:collectionId/ebay-schedule", async (request, response) => {
  try {
    const input = EbayScheduleSchema.parse(request.body);
    const userId = request.cardPilotUser.id;
    const draft = await cloudServices.ebaySelling.draft(userId, request.params.collectionId);
    if (!draft) return response.status(404).json({ error: "Save the auction draft before scheduling it." });
    const parsed = editableEbayDraft(draft);
    if (parsed.listingFormat !== "AUCTION") return response.status(400).json({ error: "Only auction listings can be scheduled by ending time." });
    const schedule = calculateAuctionSchedule({ desiredEndAt: input.desiredEndAt, durationDays: parsed.auctionDurationDays });
    const scheduled = await cloudServices.ebaySelling.schedule(userId, request.params.collectionId, schedule);
    response.json({ draft: scheduled, ...schedule });
  } catch (error) {
    response.status(error instanceof ZodError ? 400 : 500).json({ error: error instanceof ZodError ? error.issues[0]?.message : error.message ?? "CardPilot could not schedule this auction." });
  }
});

app.delete("/api/collection/:collectionId/ebay-schedule", async (request, response) => {
  try {
    response.json({ draft: await cloudServices.ebaySelling.cancelSchedule(request.cardPilotUser.id, request.params.collectionId) });
  } catch (error) {
    response.status(409).json({ error: error.message ?? "CardPilot could not cancel this schedule." });
  }
});

app.post("/api/collection/:collectionId/ebay-end", async (request, response) => {
  if (request.body?.confirmation !== "END") {
    return response.status(400).json({ error: "Explicit end-listing confirmation is required." });
  }
  try {
    const userId = request.cardPilotUser.id;
    const draft = await cloudServices.ebaySelling.draft(userId, request.params.collectionId);
    if (!draft?.ebayOfferId || draft.status !== "published") {
      return response.status(404).json({ error: "No active CardPilot eBay listing was found." });
    }
    const token = await ebaySellerAccessToken(userId);
    await ebaySelling.request(token, `/sell/inventory/v1/offer/${encodeURIComponent(draft.ebayOfferId)}/withdraw`, { method: "POST" });
    response.json({ draft: await cloudServices.ebaySelling.markEnded(userId, request.params.collectionId) });
  } catch (error) {
    response.status(502).json({ error: error.message ?? "eBay could not end this listing." });
  }
});

app.post("/api/collection/:collectionId/ebay-relist", async (request, response) => {
  if (request.body?.confirmation !== "RELIST") {
    return response.status(400).json({ error: "Explicit relisting confirmation is required." });
  }
  try {
    const draft = await cloudServices.ebaySelling.draft(request.cardPilotUser.id, request.params.collectionId);
    if (!draft || draft.status !== "ended") return response.status(404).json({ error: "No ended CardPilot eBay listing was found." });
    response.json({ draft: await cloudServices.ebaySelling.prepareRelist(request.cardPilotUser.id, request.params.collectionId) });
  } catch (error) {
    response.status(500).json({ error: error.message ?? "CardPilot could not prepare this card for relisting." });
  }
});

app.post("/api/collection/:collectionId/ebay-revise", async (request, response) => {
  if (request.body?.confirmation !== "REVISE" || !["PRICE_ONLY", "FULL", "SHIPPING_ONLY"].includes(request.body?.revisionScope)) {
    return response.status(400).json({ error: "Explicit revision confirmation is required." });
  }
  try {
    const userId = request.cardPilotUser.id;
    const card = await collectionStore.get(userId, request.params.collectionId);
    const saved = card && await cloudServices.ebaySelling.draft(userId, card.collectionId);
    if (!card || !saved?.ebayOfferId || saved.status !== "published") {
      return response.status(404).json({ error: "No active CardPilot eBay listing was found." });
    }
    const shippingOnly = request.body.revisionScope === "SHIPPING_ONLY";
    const requestedFulfillmentPolicyId = shippingOnly
      ? String(request.body?.fulfillmentPolicyId ?? "").trim()
      : null;
    if (shippingOnly && !requestedFulfillmentPolicyId) {
      return response.status(400).json({ error: "Choose a shipping policy before applying the shipping change." });
    }
    const token = await ebaySellerAccessToken(userId);
    if (shippingOnly) {
      const setup = await loadEbaySellerSetup(token);
      if (!setup.fulfillmentPolicies.some((policy) => policy.id === requestedFulfillmentPolicyId)) {
        return response.status(400).json({ error: "That shipping policy is not available for this connected eBay seller." });
      }
    }
    const draft = {
      ...editableEbayDraft(saved),
      ...(shippingOnly ? { fulfillmentPolicyId: requestedFulfillmentPolicyId } : {}),
    };
    if (!shippingOnly || requestedFulfillmentPolicyId) {
      const safetyShipping = shippingOnly
        ? await listingBuyerShippingCents(token, requestedFulfillmentPolicyId)
        : null;
      await assertListingCostSafety(userId, draft, token, safetyShipping);
    }
    const sku = `cardpilot-${card.collectionId}`;
    const existingOffer = await ebaySelling.request(token, `/sell/inventory/v1/offer/${encodeURIComponent(saved.ebayOfferId)}`);
    const [front, back] = await Promise.all([
      collectionStore.image(userId, card.collectionId, "front"),
      collectionStore.image(userId, card.collectionId, "back"),
    ]);
    const availableImages = { front, back };
    const imageUrls = ebayListingImageUrls(userId, card, draft, availableImages);
    const inventoryCondition = inventoryConditionForCard({
      categoryId: draft.categoryId,
      isGraded: card.grading?.isGraded,
      condition: draft.condition,
    });
    const existingInventory = request.body.revisionScope === "FULL"
      ? await ebaySelling.request(token, `/sell/inventory/v1/inventory_item/${encodeURIComponent(sku)}`)
      : null;
    const contentChanged = request.body.revisionScope === "FULL" && (existingInventory?.product?.title !== draft.title ||
      existingInventory?.product?.description !== draft.description ||
      existingInventory?.conditionDescription !== draft.conditionDescription ||
      JSON.stringify(existingInventory?.product?.aspects ?? {}) !== JSON.stringify(draft.aspects ?? {}));
    if (contentChanged) {
      await ebaySelling.request(token, `/sell/inventory/v1/inventory_item/${encodeURIComponent(sku)}`, {
        method: "PUT",
        body: { availability: { shipToLocationAvailability: { quantity: 1 } }, ...inventoryCondition,
          conditionDescription: draft.conditionDescription,
          product: { title: draft.title, description: draft.description, aspects: draft.aspects, imageUrls } },
      });
    }
    const policyChanged = shippingOnly || (request.body.revisionScope === "FULL" && (String(existingOffer?.categoryId ?? "") !== draft.categoryId ||
      String(existingOffer?.merchantLocationKey ?? "") !== draft.merchantLocationKey ||
      String(existingOffer?.listingPolicies?.fulfillmentPolicyId ?? "") !== draft.fulfillmentPolicyId ||
      String(existingOffer?.listingPolicies?.paymentPolicyId ?? "") !== draft.paymentPolicyId ||
      String(existingOffer?.listingPolicies?.returnPolicyId ?? "") !== draft.returnPolicyId));
    if (draft.listingFormat === "FIXED_PRICE" && !policyChanged) {
      const bulkResult = await ebaySelling.request(token, "/sell/inventory/v1/bulk_update_price_quantity", {
        method: "POST",
        body: { requests: [{ sku, shipToLocationAvailability: { quantity: 1 }, offers: [{
          offerId: saved.ebayOfferId,
          availableQuantity: 1,
          price: { value: (draft.priceCents / 100).toFixed(2), currency: draft.currency },
        }] }] },
      });
      const failed = bulkResult?.responses?.find((item) => Number(item.statusCode) >= 300 || item.errors?.length);
      if (failed) {
        const detail = failed.errors?.[0];
        throw new Error(detail?.message ?? detail?.longMessage ?? "eBay could not update the active listing price.");
      }
    } else {
      await ebaySelling.request(token, `/sell/inventory/v1/offer/${encodeURIComponent(saved.ebayOfferId)}`, {
        method: "PUT",
        body: { sku, marketplaceId: ebayMarketplaceId, format: draft.listingFormat,
        availableQuantity: 1, categoryId: draft.categoryId,
        merchantLocationKey: draft.merchantLocationKey,
        listingDuration: draft.listingFormat === "AUCTION" ? `DAYS_${draft.auctionDurationDays}` : "GTC",
        listingPolicies: { fulfillmentPolicyId: draft.fulfillmentPolicyId,
          paymentPolicyId: draft.paymentPolicyId, returnPolicyId: draft.returnPolicyId },
        pricingSummary: draft.listingFormat === "AUCTION" ? {
          auctionStartPrice: { value: (draft.auctionStartPriceCents / 100).toFixed(2), currency: draft.currency },
          ...(draft.auctionReservePriceCents > 0 ? { auctionReservePrice: { value: (draft.auctionReservePriceCents / 100).toFixed(2), currency: draft.currency } } : {}),
        } : { price: { value: (draft.priceCents / 100).toFixed(2), currency: draft.currency } } },
      });
    }
    if (shippingOnly) {
      await cloudServices.ebaySelling.saveDraft(userId, card.collectionId, draft, ebaySellEnvironment);
    }
    if (!shippingOnly && shouldSyncCollectionValue(draft)) {
      await syncCollectionValueToListing(userId, card, draft.listingFormat === "AUCTION" ? draft.auctionStartPriceCents : draft.priceCents, draft.currency);
    }
    response.json({ draft: await cloudServices.ebaySelling.draft(userId, card.collectionId) });
  } catch (error) {
    response.status(error.status ?? 502).json({ error: error.message ?? "eBay could not revise this listing." });
  }
});

async function syncEbaySalesForUser(userId) {
  const token = await ebaySellerAccessToken(userId);
  const drafts = await cloudServices.ebaySelling.drafts(userId);
  const byListingId = new Map(drafts.filter((draft) => draft.ebayListingId).map((draft) => [String(draft.ebayListingId), draft]));
  const since = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
  const until = new Date().toISOString();
  const filter = encodeURIComponent(`creationdate:[${since}..${until}]`);
  const payload = await ebaySelling.request(token, `/sell/fulfillment/v1/order?filter=${filter}&limit=200`);
  let saved = 0;
  for (const order of payload?.orders ?? []) {
    for (const item of order.lineItems ?? []) {
      if (String(order.orderPaymentStatus ?? "").toUpperCase() !== "PAID") continue;
      const listingId = String(item.legacyItemId ?? item.itemId ?? "");
      const draft = byListingId.get(listingId);
      const price = item.lineItemCost ?? item.total ?? {};
      const converted = await usdCurrencyConverter.convert(
        price.value ?? 0,
        String(price.currency ?? "USD"),
      );
      if (!converted) continue;
      await cloudServices.ebaySelling.saveSale(userId, {
        saleId: randomUUID(), collectionId: draft?.collectionId ?? null,
        orderId: String(order.orderId), lineItemId: String(item.lineItemId), listingId,
        orderStatus: String(order.orderFulfillmentStatus ?? order.orderPaymentStatus ?? "UNKNOWN"),
        amountCents: Math.max(0, Math.round(Number(converted.value) * 100)),
        currency: "USD", quantity: Math.max(1, Number(item.quantity ?? 1)),
        soldAt: order.creationDate ?? new Date().toISOString(),
      });
      saved += 1;
    }
  }
  const refreshedDrafts = await cloudServices.ebaySelling.drafts(userId);
  for (const draft of refreshedDrafts.filter((item) => item.status === "published" && item.ebayOfferId)) {
    const offer = await ebaySelling.request(token, `/sell/inventory/v1/offer/${encodeURIComponent(draft.ebayOfferId)}`);
    if (offer?.status !== "PUBLISHED") await cloudServices.ebaySelling.markEnded(userId, draft.collectionId);
  }
  return { checked: payload?.total ?? payload?.orders?.length ?? 0, saved };
}

app.post("/api/ebay/sales/sync", async (request, response) => {
  try { response.json(await syncEbaySalesForUser(request.cardPilotUser.id)); }
  catch (error) { response.status(502).json({ error: error.message ?? "CardPilot could not sync eBay sales." }); }
});

app.post("/api/admin/users/:userId/ebay-sales/sync", async (request, response) => {
  if (!request.cardPilotUser?.email || !adminEmails.has(request.cardPilotUser.email.toLowerCase())) {
    return response.status(403).json({ error: "Administrator access is required." });
  }
  if (request.body?.confirmation !== "SYNC_USER_EBAY_SALES") {
    return response.status(400).json({ error: "Explicit sales-sync confirmation is required." });
  }
  try {
    const connection = await cloudServices.ebaySelling.connection(request.params.userId);
    if (!connection) return response.status(404).json({ error: "That user has not connected an eBay seller account." });
    response.json(await syncEbaySalesForUser(request.params.userId));
  } catch (error) {
    response.status(error?.status ?? 502).json({ error: error.message ?? "CardPilot could not sync this user's eBay sales. Ask the user to reconnect eBay and try again." });
  }
});

app.get("/api/ebay/sales", async (request, response) => {
  try {
    const sales = await cloudServices.ebaySelling.sales(request.cardPilotUser.id);
    response.json({ sales, totalAmountCents: sales.reduce((sum, sale) => sum + sale.amount_cents, 0), currency: sales[0]?.currency ?? "USD" });
  } catch (error) { response.status(500).json({ error: error.message ?? "CardPilot could not load eBay sales." }); }
});

const EbayShipmentSchema = z.object({
  confirmation: z.literal("SHIP"),
  shippingCarrierCode: z.enum(["USPS", "UPS", "FedEx", "DHL"]),
  trackingNumber: z.string().trim().min(3).max(100),
}).strict();

app.post("/api/ebay/sales/:saleId/ship", async (request, response) => {
  try {
    const input = EbayShipmentSchema.parse(request.body);
    const userId = request.cardPilotUser.id;
    const sale = await cloudServices.ebaySelling.sale(userId, request.params.saleId);
    if (!sale) return response.status(404).json({ error: "That paid eBay sale was not found." });
    if (String(sale.order_status).toUpperCase() === "FULFILLED") {
      return response.status(409).json({ error: "eBay already marks this sale as shipped." });
    }
    const connection = await cloudServices.ebaySelling.connection(userId);
    const hasWriteScope = String(connection?.scopes ?? "").split(/\s+/)
      .includes("https://api.ebay.com/oauth/api_scope/sell.fulfillment");
    if (!hasWriteScope) {
      return response.status(409).json({ error: "Reconnect eBay permissions before sending shipment tracking." });
    }
    const token = await ebaySellerAccessToken(userId);
    const shippedAt = new Date().toISOString();
    await ebaySelling.request(token, `/sell/fulfillment/v1/order/${encodeURIComponent(sale.order_id)}/shipping_fulfillment`, {
      method: "POST",
      body: {
        lineItems: [{ lineItemId: sale.line_item_id, quantity: sale.quantity }],
        shippedDate: shippedAt,
        shippingCarrierCode: input.shippingCarrierCode,
        trackingNumber: input.trackingNumber,
      },
    });
    const updated = await cloudServices.ebaySelling.markSaleShipped(userId, sale.sale_id, {
      shippingCarrierCode: input.shippingCarrierCode,
      trackingNumber: input.trackingNumber,
      shippedAt,
    });
    response.json({ sale: updated });
  } catch (error) {
    response.status(error instanceof ZodError ? 400 : 502).json({
      error: error instanceof ZodError ? error.issues[0]?.message : error.message ?? "eBay could not confirm this shipment.",
    });
  }
});

function csvCell(value) {
  let text = String(value ?? "");
  if (/^[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

app.get("/api/ebay/sales/export.csv", async (request, response) => {
  try {
    const userId = request.cardPilotUser.id;
    const [sales, drafts] = await Promise.all([
      cloudServices.ebaySelling.sales(userId),
      cloudServices.ebaySelling.drafts(userId),
    ]);
    const titleByCollection = new Map(drafts.map((draft) => [draft.collectionId, draft.title]));
    const rows = [["Sold date", "Card", "Listing ID", "Amount", "Currency", "Quantity", "Shipment status", "Carrier", "Tracking number"]];
    for (const sale of sales) rows.push([
      sale.sold_at, titleByCollection.get(sale.collection_id) ?? "Saved card", sale.listing_id,
      (sale.amount_cents / 100).toFixed(2), sale.currency, sale.quantity,
      sale.order_status, sale.shipping_carrier_code, sale.tracking_number,
    ]);
    const csv = `${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
    response.set({
      "Cache-Control": "private, no-store",
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="cardpilot-ebay-sales-${new Date().toISOString().slice(0, 10)}.csv"`,
    });
    response.send(csv);
  } catch (error) {
    response.status(500).json({ error: error.message ?? "CardPilot could not export eBay sales." });
  }
});

app.get("/api/account/export", async (request, response) => {
  try {
    const cards = await collectionStore.export(collectionUserId(request));
    const exportedAt = new Date().toISOString();
    const imageWarnings = cards.flatMap((card) => (card.imageWarnings ?? []).map((warning) => ({
      collectionId: card.collectionId,
      title: card.title,
      warning,
    })));
    const backup = {
      schemaVersion: "cardpilot-account-backup-v1",
      exportedAt,
      account: { email: request.cardPilotUser?.email ?? null },
      cardCount: cards.length,
      ...(imageWarnings.length ? { warnings: imageWarnings } : {}),
      cards,
    };
    response.set({
      "Cache-Control": "private, no-store",
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="cardpilot-backup-${exportedAt.slice(0, 10)}.json"`,
      "X-CardPilot-Backup-Warning-Count": String(imageWarnings.length),
    });
    // Keep the response compact. Embedded images dominate backup size, and pretty
    // printing can needlessly increase both server memory and download time.
    response.send(`${JSON.stringify(backup)}\n`);
  } catch (error) {
    console.error("CardPilot account export failed", error);
    response.status(500).json({
      error: "CardPilot could not prepare the collection backup.",
    });
  }
});


app.get("/api/account/collection.csv", async (request, response) => {
  try {
    const cards = await collectionStore.list(collectionUserId(request));
    const exportedAt = new Date().toISOString();
    response.set({
      "Cache-Control": "private, no-store",
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="cardpilot-collection-${exportedAt.slice(0, 10)}.csv"`,
    });
    response.send(collectionSpreadsheetCsv(cards));
  } catch (error) {
    console.error("CardPilot collection spreadsheet export failed", error);
    response.status(500).json({
      error: "CardPilot could not prepare the collection spreadsheet.",
    });
  }
});

const AccountDeletionSchema = z.object({
  password: z.string().min(8).max(128),
  confirmation: z.literal("DELETE"),
}).strict();

app.delete("/api/account", async (request, response) => {
  if (!cloudServices || collectionStore.mode !== "supabase") {
    response.status(409).json({ error: "Cloud accounts are not enabled." });
    return;
  }
  try {
    const input = AccountDeletionSchema.parse(request.body);
    await cloudServices.auth.verifyPassword(
      request.cardPilotUser.email,
      input.password,
    );
    await collectionStore.removeAllForUser(request.cardPilotUser.id);
    await cloudServices.auth.deleteUser(request.cardPilotUser.id);
    cloudServices.auth.clearSessionCookies(response);
    response.status(204).end();
  } catch (error) {
    if (!(error instanceof ZodError)) {
      console.error("CardPilot account deletion failed", {
        status: error?.status,
        code: error?.code,
      });
    }
    response.status(400).json({
      error:
        "CardPilot could not delete the account. Verify the password and type DELETE exactly.",
    });
  }
});

app.get("/api/collection", async (request, response) => {
  try {
    const userId = collectionUserId(request);
    let cards = await collectionStore.list(userId);
    let drafts = cloudServices ? await cloudServices.ebaySelling.drafts(userId) : [];
    const buyerShippingByPolicy = cloudServices ? await buyerShippingForDrafts(userId, drafts) : new Map();
    const engagement = cloudServices
      ? await ebayEngagementForDrafts(userId, drafts)
      : { byListingId: new Map(), activeListingsById: new Map() };
    if (cloudServices) {
      ({ cards, drafts } = await reconcileActiveEbayPrices(
        userId,
        cards,
        drafts,
        engagement.activeListingsById,
      ));
    }
    const sellingByCard = new Map(drafts.map((draft) => [draft.collectionId, {
      status: draft.status, listingId: draft.ebayListingId ?? null,
      listingUrl: draft.ebayListingId ? `https://www.ebay.com/itm/${encodeURIComponent(draft.ebayListingId)}` : null,
      priceCents: draft.priceCents, currency: draft.currency,
      buyerShippingCostCents: buyerShippingByPolicy.get(draft.fulfillmentPolicyId) ?? null,
      viewCount: engagement.byListingId.get(String(draft.ebayListingId))?.viewCount ?? null,
      impressionCount: engagement.byListingId.get(String(draft.ebayListingId))?.impressionCount ?? null,
      watcherCount: engagement.byListingId.get(String(draft.ebayListingId))?.watcherCount ?? null,
      publishedAt: draft.publishedAt ?? null, endedAt: draft.endedAt ?? null,
      soldAt: draft.soldAt ?? null, soldAmountCents: draft.soldAmountCents ?? null,
      soldCurrency: draft.soldCurrency ?? null,
      promotionAdRatePercent: draft.promotion?.status === "promoted"
        ? Number(draft.promotion.adRatePercent ?? draft.promotionAdRatePercent ?? 0) || null
        : null,
    }]));
    response.json({
      cards: cards.map((card) => ({ ...card, selling: sellingByCard.get(card.collectionId) })),
    });
  } catch (error) {
    console.error("Collection loading failed", error);
    response.status(500).json({
      error: "CardPilot could not load the collection. Please try again.",
    });
  }
});

app.get("/api/collection-import/status", async (request, response) => {
  if (!cloudServices || !localCollectionImportEnabled) {
    response.json({ enabled: false, localCount: 0, readyCount: 0 });
    return;
  }
  try {
    response.json({
      enabled: true,
      ...(await localImportStatus({
        userId: request.cardPilotUser.id,
        localStore: localCollectionStore,
        cloudRepository: cloudServices.collection,
      })),
    });
  } catch (error) {
    console.error("Local collection import status failed", error);
    response.status(500).json({
      error: "CardPilot could not check the local collection.",
    });
  }
});

app.post("/api/collection-import", async (request, response) => {
  if (!cloudServices || !localCollectionImportEnabled) {
    response.status(403).json({
      error: "Local collection import is not enabled.",
    });
    return;
  }
  try {
    response.json(
      await importLocalCollection({
        userId: request.cardPilotUser.id,
        localStore: localCollectionStore,
        cloudRepository: cloudServices.collection,
      }),
    );
  } catch (error) {
    console.error("Local collection import failed", error);
    response.status(500).json({
      error:
        "CardPilot stopped the import because one local card could not be copied. Cards already copied remain safe.",
    });
  }
});

app.post("/api/collection", async (request, response) => {
  try {
    let card = await collectionStore.create(
      collectionUserId(request),
      request.body,
    );
    let automation = null;
    if (cloudServices && request.cardPilotUser?.id) {
      try {
        const result = await runCardAutopilot(request.cardPilotUser.id, card);
        card = result.card;
        automation = result.automation;
      } catch (automationError) {
        console.error("Card Autopilot preparation failed", automationError);
        automation = {
          status: "failed",
          publish: false,
          reason: automationError.message ?? "CardPilot saved the card but could not prepare its automatic listing.",
        };
      }
    }
    response.status(201).json({ card, automation });
  } catch (error) {
    if (error instanceof ZodError || error instanceof TypeError) {
      response.status(400).json({
        error: "The saved card details or images are incomplete or invalid.",
      });
      return;
    }

    console.error("Collection save failed", error);
    response.status(500).json({
      error: "CardPilot could not save this card. Please try again.",
    });
  }
});

app.put("/api/collection/:collectionId", async (request, response) => {
  try {
    const card = await collectionStore.update(
      collectionUserId(request),
      request.params.collectionId,
      request.body,
    );
    if (!card) {
      response.status(404).json({ error: "That saved card was not found." });
      return;
    }
    response.json({ card });
  } catch (error) {
    if (error instanceof ZodError) {
      response.status(400).json({ error: "The card details are invalid." });
      return;
    }

    console.error("Collection update failed", error);
    response.status(500).json({
      error: "CardPilot could not update this card. Please try again.",
    });
  }
});

app.delete("/api/collection/:collectionId", async (request, response) => {
  try {
    const userId = collectionUserId(request);
    const result = await removeCollectionCardSafely({
      userId,
      collectionId: request.params.collectionId,
      confirmation: request.body?.confirmation,
      collectionStore,
      ebaySellingStore: cloudServices?.ebaySelling ?? null,
      endActiveListing: async (draft) => {
        try {
          const token = await ebaySellerAccessToken(userId);
          await ebaySelling.request(token, `/sell/inventory/v1/offer/${encodeURIComponent(draft.ebayOfferId)}/withdraw`, { method: "POST" });
        } catch (error) {
          if (!error.status) error.status = 502;
          throw error;
        }
      },
    });
    if (!result.removed) {
      response.status(404).json({ error: "That saved card was not found." });
      return;
    }
    response.json({ removed: true, endedActiveEbayListing: result.endedActiveListing });
  } catch (error) {
    const status = error.status ?? 500;
    if (status >= 500) console.error("Collection removal failed", error);
    response.status(status).json({
      error: error.message ?? "CardPilot could not remove this card. Please try again.",
      code: error.code,
    });
  }
});

app.get(
  "/api/collection/:collectionId/valuation",
  async (request, response) => {
    try {
      const card = await collectionStore.get(
        collectionUserId(request),
        request.params.collectionId,
      );
      if (!card) {
        response.status(404).json({ error: "That saved card was not found." });
        return;
      }
      const preferences = await cloudServices.preferences.get(
        request.cardPilotUser.id,
      );
      response.json(
        await valuationRecommendations.snapshot(card, {
          soldExcludedObservationIds: excludedObservationIds(
            request,
            "excludeSold",
          ),
          activeExcludedObservationIds: excludedObservationIds(
            request,
            "excludeActive",
          ),
          minimumValuationCents: accountValuationFloor(preferences),
        }),
      );
    } catch (error) {
      console.error("Card valuation recommendation failed", error);
      response.status(500).json({
        error: "CardPilot could not prepare this valuation. Please try again.",
      });
    }
  },
);

app.put(
  "/api/collection/:collectionId/valuation",
  async (request, response) => {
    try {
      const preferences = await cloudServices.preferences.get(
        request.cardPilotUser.id,
      );
      const valuationFloorCents = accountValuationFloor(preferences);
      if (
        valuationFloorCents !== null &&
        Number(request.body?.amountCents) < valuationFloorCents
      ) {
        response.status(400).json({
          error: `Your account valuation floor is $${(valuationFloorCents / 100).toFixed(2)}.`,
        });
        return;
      }
      const card = await collectionStore.updateConfirmedValuation(
        collectionUserId(request),
        request.params.collectionId,
        request.body,
      );
      if (!card) {
        response.status(404).json({ error: "That saved card was not found." });
        return;
      }
      response.json({ card });
    } catch (error) {
      if (error instanceof ZodError) {
        response.status(400).json({
          error: "Enter a valid confirmed value and confidence level.",
        });
        return;
      }
      console.error("Confirmed card valuation save failed", error);
      response.status(500).json({
        error: "CardPilot could not save this value. Please try again.",
      });
    }
  },
);

app.delete(
  "/api/collection/:collectionId/valuation",
  async (request, response) => {
    try {
      const card = await collectionStore.clearConfirmedValuation(
        collectionUserId(request),
        request.params.collectionId,
      );
      if (!card) {
        response.status(404).json({ error: "That saved card was not found." });
        return;
      }
      response.json({ card });
    } catch (error) {
      console.error("Confirmed card valuation removal failed", error);
      response.status(500).json({
        error: "CardPilot could not clear this value. Please try again.",
      });
    }
  },
);

app.put(
  "/api/collection/:collectionId/listing-price-floor",
  async (request, response) => {
    try {
      const card = await collectionStore.updateListingPriceFloor(
        collectionUserId(request),
        request.params.collectionId,
        request.body,
      );
      if (!card) {
        response.status(404).json({ error: "That saved card was not found." });
        return;
      }
      response.json({ card });
    } catch (error) {
      if (error instanceof ZodError) {
        response.status(400).json({
          error: "Enter a valid minimum listing price or leave it blank.",
        });
        return;
      }
      console.error("Card listing price floor save failed", error);
      response.status(500).json({
        error: "CardPilot could not save this listing floor. Please try again.",
      });
    }
  },
);

app.get(
  "/api/collection/:collectionId/images/:side",
  async (request, response) => {
    if (!new Set(["front", "back"]).has(request.params.side)) {
      response.status(404).end();
      return;
    }

    try {
      const image = await collectionStore.image(
        collectionUserId(request),
        request.params.collectionId,
        request.params.side,
        request.query.size === "thumbnail" ? "thumbnail" : "original",
      );
      if (!image) {
        response.status(404).end();
        return;
      }
      if (image.signedUrl) {
        response.set(
          "Cache-Control",
          request.query.size === "thumbnail"
            ? "private, max-age=300"
            : "private, no-store",
        );
        response.redirect(302, image.signedUrl);
        return;
      }
      const contents = await readFile(image.filePath);
      response.type(image.mimeType).send(contents);
    } catch (error) {
      if (error?.code === "ENOENT") {
        response.status(404).end();
        return;
      }
      console.error("Collection image loading failed", error);
      response.status(500).end();
    }
  },
);

app.get(
  "/api/collection/:collectionId/active-market",
  async (request, response) => {
    const providerStartedAt = performance.now();
    try {
      const card = await collectionStore.get(
        collectionUserId(request),
        request.params.collectionId,
      );
      if (!card) {
        response.status(404).json({ error: "That saved card was not found." });
        return;
      }
      if (!activeMarket) {
        response.status(503).json({
          error:
            "Active eBay market search is not configured yet. Add the Production eBay credentials and restart CardPilot.",
        });
        return;
      }
      const marketIdentity = await marketIdentityContext(
        collectionUserId(request),
        card,
      );
      const learnedExclusions = await learnedMarketExclusions(
        request,
        card,
        "active_market",
      );
      const snapshot = await activeMarket.snapshot(card.fields, {
          confirmedReferenceItemId: card.ebayReference?.itemId ?? null,
          grading: card.grading,
          valuationProfile: card.valuationProfile,
          excludedObservationIds: [...new Set([
            ...excludedObservationIds(request),
            ...learnedExclusions.ids,
          ])],
          ...marketIdentity,
        });
      snapshot.learning = {
        personalExclusionsApplied: learnedExclusions.personalCount,
        globalExclusionsApplied: learnedExclusions.globalCount,
      };
      recordProviderUsage({
        provider: "ebay",
        operation: "active_market",
        success: true,
        durationMs: performance.now() - providerStartedAt,
        returnedCount: snapshot.candidateCount ?? 0,
        usefulCount: snapshot.exactMatchedCount ?? 0,
      });
      response.json(snapshot);
    } catch (error) {
      recordProviderUsage({
        provider: "ebay",
        operation: "active_market",
        success: false,
        durationMs: performance.now() - providerStartedAt,
      });
      if (error instanceof TypeError) {
        response.status(422).json({ error: error.message });
        return;
      }
      if (error instanceof EbayApiError) {
        console.error("eBay active-market search failed", {
          service: error.service,
          status: error.status,
          code: error.code,
        });
        if (error.status === 429) {
          response.status(429).json({
            error: "eBay market search is busy. Wait a moment and try again.",
          });
          return;
        }
        if (
          error.service === "oauth" ||
          error.status === 401 ||
          error.status === 403
        ) {
          response.status(503).json({
            error:
              "eBay Browse API access was rejected. Verify the Production credentials and Buy API access.",
          });
          return;
        }
      } else {
        console.error("eBay active-market search failed", error);
      }
      response.status(502).json({
        error: "CardPilot could not reach eBay market search. Please try again.",
      });
    }
  },
);

app.get(
  "/api/collection/:collectionId/sold-comps",
  async (request, response) => {
    const providerStartedAt = performance.now();
    try {
      const card = await collectionStore.get(
        collectionUserId(request),
        request.params.collectionId,
      );
      if (!card) {
        response.status(404).json({ error: "That saved card was not found." });
        return;
      }
      if (!soldComps) {
        response.status(503).json({
          error:
            "Completed-sales search is temporarily unavailable.",
        });
        return;
      }
      const marketIdentity = await marketIdentityContext(
        collectionUserId(request),
        card,
      );
      const learnedExclusions = await learnedMarketExclusions(
        request,
        card,
        "sold_comps",
      );
      const snapshot = await soldComps.snapshot(
          card.fields,
          card.grading,
          card.valuationProfile,
          {
            excludedObservationIds: [...new Set([
              ...excludedObservationIds(request),
              ...learnedExclusions.ids,
            ])],
            ...marketIdentity,
          },
        );
      snapshot.learning = {
        personalExclusionsApplied: learnedExclusions.personalCount,
        globalExclusionsApplied: learnedExclusions.globalCount,
      };
      recordProviderUsage({
        provider: "the_card_api",
        operation: "sold_comps",
        success: true,
        durationMs: performance.now() - providerStartedAt,
        returnedCount: snapshot.candidateCount ?? 0,
        usefulCount: snapshot.exactMatchedCount ?? 0,
      });
      response.json(snapshot);
    } catch (error) {
      recordProviderUsage({
        provider: "the_card_api",
        operation: "sold_comps",
        success: false,
        durationMs: performance.now() - providerStartedAt,
      });
      if (error instanceof TypeError) {
        response.status(422).json({ error: error.message });
        return;
      }
      if (error instanceof TheCardApiError) {
        console.error("The Card API sold-comps search failed", {
          status: error.status,
          code: error.code,
        });
        if (error.status === 429) {
          response.status(429).json({
            error:
              "Completed-sales search has reached its current request limit. Wait and try again later.",
          });
          return;
        }
        if (error.status === 401 || error.status === 403) {
          response.status(503).json({
            error:
              "Completed-sales search is temporarily unavailable.",
          });
          return;
        }
      } else {
        console.error("The Card API sold-comps search failed", error);
      }
      response.status(502).json({
        error:
          "CardPilot could not reach the completed-sales provider. Please try again.",
      });
    }
  },
);

app.post("/api/identify-card", async (request, response) => {
  if (!process.env.OPENAI_API_KEY) {
    response.status(503).json({
      error:
        "Card identification is not configured yet. Add OPENAI_API_KEY to frontend/.env and restart CardPilot.",
    });
    return;
  }

  const providerStartedAt = performance.now();
  let providerInvoked = false;
  try {
    const identificationEngine = new IdentificationEngine({
      evidenceEngine: openaiEvidence,
      candidateGenerator: remoteCatalogCandidates,
      model: accuracyModel,
      webEvidence,
    });
    providerInvoked = true;
    const identification = await identificationEngine.identify(request.body);
    const identifiedFields = Object.values(identification.fields).filter((field) => field.value !== null);
    recordProviderUsage({
      provider: "openai",
      operation: "card_identification",
      success: true,
      durationMs: performance.now() - providerStartedAt,
      returnedCount: identifiedFields.length,
      usefulCount: identifiedFields.filter((field) => field.confidence >= 0.7).length,
    });
    const webFields = identifiedFields.filter((field) =>
      field.inferenceSource === "web" || field.inferenceSource === "mixed",
    );
    if (identification.pipeline.stages.some((stage) => stage.name === "web_evidence")) {
      recordProviderUsage({
        provider: "google_vision",
        operation: "web_detection",
        success: !identification.pipeline.stages.some((stage) =>
          stage.name === "web_evidence" && stage.status === "degraded",
        ),
        durationMs: identification.pipeline.stages.find((stage) => stage.name === "web_evidence")?.durationMs ?? 0,
        returnedCount: webFields.length,
        usefulCount: webFields.filter((field) => field.confidence >= 0.7).length,
      });
    }
    console.info(
      "Card identification completed",
      JSON.stringify({
        identificationId: identification.identificationId,
        model: identification.pipeline.model,
        totalDurationMs: identification.pipeline.totalDurationMs,
        stages: identification.pipeline.stages,
      }),
    );
    response.setHeader(
      "Server-Timing",
      identification.pipeline.stages
        .map((stage) => `${stage.name};dur=${stage.durationMs}`)
        .join(", "),
    );
    response.json({ identification });
  } catch (error) {
    if (providerInvoked) {
      recordProviderUsage({
        provider: "openai",
        operation: "card_identification",
        success: false,
        durationMs: performance.now() - providerStartedAt,
      });
    }
    if (error instanceof ImageIntakeError) {
      response.status(error.status).json({ error: error.message });
      return;
    }

    console.error("Card identification failed", error);

    if (error instanceof OpenAI.AuthenticationError) {
      response.status(503).json({
        error:
          "The OpenAI API key is invalid. Update frontend/.env and restart CardPilot.",
      });
      return;
    }

    if (error instanceof OpenAI.RateLimitError) {
      const quotaCodes = new Set([
        "insufficient_quota",
        "credit_balance_exhausted",
        "organization_spend_limit_exceeded",
        "project_spend_limit_exceeded",
        "organization_usage_limit_exceeded",
      ]);

      if (quotaCodes.has(error.code)) {
        response.status(429).json({
          error:
            "Your OpenAI API account has no available quota. Add API billing or credits, then try again.",
        });
        return;
      }

      response.status(429).json({
        error:
          "The identification service is busy. Wait a moment and try again.",
      });
      return;
    }

    response.status(502).json({
      error:
        error instanceof Error && error.message.startsWith("The card evidence")
          ? error.message
          : "CardPilot could not reach the identification service. Please try again.",
    });
  }
});

app.post("/api/pokemon/catalog-search", async (request, response) => {
  const limit = request.body?.limit ?? 6;
  if (!Number.isInteger(limit) || limit < 1 || limit > 12) {
    response.status(400).json({
      error: "The Pokémon catalog-search limit must be from 1 through 12.",
    });
    return;
  }

  const providerStartedAt = performance.now();
  try {
    const fields = CandidateValuesSchema.parse(request.body?.fields);
    const result = await pokemonCatalog.search(fields, { limit });
    recordProviderUsage({
      provider: "pokemon_tcg",
      operation: "catalog_search",
      success: true,
      durationMs: performance.now() - providerStartedAt,
      returnedCount: result.candidates.length,
      usefulCount: result.candidates.filter((candidate) => candidate.matchScore >= 0.65).length,
    });
    console.info(
      "Pokémon catalog search completed",
      JSON.stringify({
        candidateCount: result.candidates.length,
        queryCount: result.queriesUsed.length,
        cacheStatus: result.cacheStatus,
        authenticated: result.source.authenticated,
      }),
    );
    response.json(result);
  } catch (error) {
    recordProviderUsage({
      provider: "pokemon_tcg",
      operation: "catalog_search",
      success: false,
      durationMs: performance.now() - providerStartedAt,
    });
    if (error instanceof ZodError) {
      response.status(400).json({
        error: "The Pokémon catalog-search card details are invalid.",
      });
      return;
    }
    if (error instanceof TypeError) {
      response.status(422).json({ error: error.message });
      return;
    }
    if (error instanceof PokemonTcgApiError) {
      console.error("Pokémon TCG API catalog search failed", {
        status: error.status,
        code: error.code,
      });
      if (error.status === 429) {
        response.status(429).json({
          error:
            "The Pokémon catalog has reached its current request limit. Wait a moment and try again.",
        });
        return;
      }
      if (error.status === 401 || error.status === 403) {
        response.status(503).json({
          error:
            "The Pokémon TCG API key was rejected. Verify POKEMON_TCG_API_KEY or remove it to use reduced unauthenticated access.",
        });
        return;
      }
    } else {
      console.error("Pokémon catalog search failed", error);
    }
    response.status(502).json({
      error:
        "The Pokémon catalog is temporarily unavailable. CardPilot identification and eBay pricing still work.",
    });
  }
});

app.post("/api/card-catalog/candidates", async (request, response) => {
  if (!theCardCatalog) return response.status(503).json({ error: "The card catalog is temporarily unavailable." });
  const providerStartedAt = performance.now();
  try {
    const identification = CardIdentificationResultSchema.parse(request.body?.identification);
    const candidates = await remoteCatalogCandidates.generate(identification);
    const verification = verifyCandidates(identification, candidates);
    recordProviderUsage({
      provider: "the_card_api",
      operation: "catalog_candidates",
      success: true,
      durationMs: performance.now() - providerStartedAt,
      returnedCount: candidates.filter((candidate) => candidate.id.startsWith("the-card-api-")).length,
      usefulCount: verification.candidateMatches.filter((candidate) =>
        candidate.id.startsWith("the-card-api-") && candidate.matchConfidence >= 0.65,
      ).length,
    });
    response.json({
      candidateMatches: verification.candidateMatches,
      fields: verification.fields,
    });
  } catch (error) {
    recordProviderUsage({
      provider: "the_card_api",
      operation: "catalog_candidates",
      success: false,
      durationMs: performance.now() - providerStartedAt,
    });
    if (error instanceof ZodError) return response.status(400).json({ error: "The catalog candidate request is invalid." });
    response.status(502).json({ error: "The card catalog is temporarily unavailable." });
  }
});

app.post("/api/ebay/image-search", async (request, response) => {
  if (!ebayImageSearch) {
    response.status(503).json({
      error:
        "eBay image search is not configured yet. Add the Production eBay credentials to frontend/.env and restart CardPilot.",
    });
    return;
  }

  const limit = request.body?.limit ?? 10;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    response.status(400).json({
      error: "The eBay image-search limit must be an integer from 1 through 50.",
    });
    return;
  }

  const providerStartedAt = performance.now();
  try {
    const intake = parseImageIntake(request.body);
    const result = await ebayImageSearch.searchByImage({
      imageDataUrl: intake.frontImage,
      limit,
    });
    const candidates = await visualImageMatcher.rank({
      sourceImageDataUrl: intake.frontImage,
      candidates: result.candidates,
      limit: Math.min(24, limit),
    });
    recordProviderUsage({
      provider: "ebay",
      operation: "image_search",
      success: true,
      durationMs: performance.now() - providerStartedAt,
      returnedCount: result.candidates.length,
      usefulCount: candidates.filter((candidate) => candidate.visualMatch?.score >= 0.7).length,
    });
    console.info(
      "eBay image search completed",
      JSON.stringify({
        marketplaceId: result.marketplaceId,
        candidateCount: result.candidates.length,
        total: result.total,
      }),
    );
    response.json({ ...result, candidates });
  } catch (error) {
    recordProviderUsage({
      provider: "ebay",
      operation: "image_search",
      success: false,
      durationMs: performance.now() - providerStartedAt,
    });
    if (error instanceof ImageIntakeError) {
      response.status(error.status).json({ error: error.message });
      return;
    }

    if (error instanceof EbayApiError) {
      console.error("eBay image search failed", {
        service: error.service,
        status: error.status,
        code: error.code,
      });

      if (error.status === 429) {
        response.status(429).json({
          error: "eBay image search is busy. Wait a moment and try again.",
        });
        return;
      }

      if (
        error.service === "oauth" ||
        error.status === 401 ||
        error.status === 403
      ) {
        response.status(503).json({
          error:
            "eBay Browse API access was rejected. Verify the Production client credentials and Browse API access.",
        });
        return;
      }

      if (error.service === "browse" && error.status === 400) {
        response.status(422).json({
          error:
            "eBay could not search this image. Try a clear, tightly cropped photo of the card.",
        });
        return;
      }
    } else {
      console.error("eBay image search failed", error);
    }

    response.status(502).json({
      error: "CardPilot could not reach eBay image search. Please try again.",
    });
  }
});

app.post("/api/ebay/identity-search", async (request, response) => {
  if (!ebayImageSearch) return response.status(503).json({ error: "eBay identity search is not configured." });
  try {
    const fields = CandidateValuesSchema.parse(request.body?.fields);
    const identity = fields.player ?? fields.character;
    if (!identity) return response.status(422).json({ error: "A player or Pokémon name is needed for identity search." });
    const serialDenominator = typeof fields.serialNumber === "string"
      ? fields.serialNumber.replace(/\s/g, "").match(/\/(\d{1,5})/)?.[1]
      : null;
    const specificQuery = [
      fields.year, identity, fields.manufacturer ?? fields.brand, fields.product,
      fields.setOrInsert, fields.cardNumber ? `#${fields.cardNumber}` : null,
      fields.parallel, serialDenominator ? `/${serialDenominator}` : null,
      fields.autograph === true ? "autograph" : null,
      fields.memorabilia === true ? "relic" : null,
      "trading card",
    ].filter(Boolean).join(" ");
    const discoveryQuery = [
      identity,
      fields.manufacturer ?? fields.brand,
      fields.rookieStatus === true ? "rookie" : null,
      "trading card",
    ].filter(Boolean).join(" ");
    const designQuery = [
      fields.year,
      fields.manufacturer ?? fields.brand,
      fields.product,
      fields.setOrInsert,
      fields.parallel ?? fields.finish ?? "parallel insert",
      "trading card",
    ].filter(Boolean).join(" ");
    const queries = [...new Set([specificQuery, discoveryQuery, designQuery])];
    const results = await Promise.all(
      queries.map((query) => ebayImageSearch.searchByKeywords({
        query,
        limit: 20,
        categoryId: ebayTradingCardCategoryId(fields),
      })),
    );
    const uniqueCandidates = new Map(
      results.flatMap((result) => result.candidates).map((candidate) => [candidate.itemId, candidate]),
    );
    let candidates = [...uniqueCandidates.values()];
    const frontImage = request.body?.frontImage;
    if (typeof frontImage === "string") {
      const intake = parseImageIntake({ frontImage });
      candidates = await visualImageMatcher.rank({
        sourceImageDataUrl: intake.frontImage,
        candidates,
        limit: 45,
        reflectiveFinish: isReflectiveFinish(fields),
      });
    }
    const yearVerification = deriveVisualYearVerification(fields, candidates);
    const listingTitleConsensus = buildVisualTitleConsensus(fields, candidates);
    const designConsensus = buildCrossPlayerDesignConsensus(fields, candidates);
    response.json({
      marketplaceId: results[0].marketplaceId,
      total: candidates.length,
      candidates,
      query: specificQuery,
      queriesUsed: queries,
      yearVerification,
      listingTitleConsensus,
      designConsensus,
    });
  } catch (error) {
    if (error instanceof ZodError) return response.status(400).json({ error: "The identity-search card details are invalid." });
    response.status(error instanceof TypeError ? 422 : 502).json({ error: error.message ?? "CardPilot could not search eBay by card identity." });
  }
});

app.get("/api/ebay/items/:itemId", async (request, response) => {
  if (!ebayImageSearch) {
    response.status(503).json({
      error:
        "eBay item details are not configured yet. Add the Production eBay credentials to frontend/.env and restart CardPilot.",
    });
    return;
  }

  const itemId = request.params.itemId;
  if (!itemId || itemId.length > 200) {
    response.status(400).json({ error: "A valid eBay item ID is required." });
    return;
  }

  try {
    const item = await ebayImageSearch.getItemDetails(itemId);
    response.json({ item });
  } catch (error) {
    if (error instanceof EbayApiError) {
      console.error("eBay item lookup failed", {
        service: error.service,
        status: error.status,
        code: error.code,
      });

      if (error.status === 404) {
        response.status(404).json({
          error: "That eBay listing is no longer available.",
        });
        return;
      }

      if (error.status === 429) {
        response.status(429).json({
          error: "eBay item details are busy. Wait a moment and try again.",
        });
        return;
      }

      if (
        error.service === "oauth" ||
        error.status === 401 ||
        error.status === 403
      ) {
        response.status(503).json({
          error:
            "eBay Browse API access was rejected. Verify the Production client credentials and Browse API access.",
        });
        return;
      }
    } else {
      console.error("eBay item lookup failed", error);
    }

    response.status(502).json({
      error: "CardPilot could not load this eBay listing. Please try again.",
    });
  }
});

app.post("/api/corrections", async (request, response) => {
  try {
    const record = await correctionLogger.log(request.body);
    response.status(201).json({ correctionId: record.correctionId });
  } catch (error) {
    if (error instanceof ZodError) {
      response.status(400).json({
        error: "The correction data is incomplete or invalid.",
      });
      return;
    }

    console.error("Correction logging failed", error);
    response.status(500).json({
      error: "CardPilot could not save this correction. Please try again.",
    });
  }
});

app.post("/api/identification-reviews", async (request, response) => {
  try {
    const submission = IdentificationReviewSubmissionSchema.parse(request.body);
    if (!cloudServices?.identificationFeedback || !request.cardPilotUser?.id) {
      response.status(202).json({ recorded: false, mode: "local" });
      return;
    }
    const result = await cloudServices.identificationFeedback.record(
      request.cardPilotUser.id,
      submission,
    );
    response.status(201).json({ recorded: true, ...result });
  } catch (error) {
    if (error instanceof ZodError) {
      response.status(400).json({ error: "The identification review is incomplete or invalid." });
      return;
    }
    console.error("Identification review logging failed", error);
    response.status(500).json({ error: "CardPilot could not record identification feedback." });
  }
});

app.post("/api/market-match-reviews", async (request, response) => {
  try {
    const submission = MarketFeedbackSubmissionSchema.parse(request.body);
    if (!cloudServices?.marketFeedback || !request.cardPilotUser?.id) {
      response.status(202).json({ recorded: false, mode: "local" });
      return;
    }
    const result = await cloudServices.marketFeedback.record(
      request.cardPilotUser.id,
      submission,
    );
    response.status(result.recorded ? 201 : 202).json(result);
  } catch (error) {
    if (error instanceof ZodError) {
      response.status(400).json({ error: "The market-match feedback is incomplete or invalid." });
      return;
    }
    console.error("Market-match feedback logging failed", error);
    response.status(500).json({ error: "CardPilot could not record this match feedback." });
  }
});

const distDirectory = path.resolve(currentDirectory, "../dist");

if (existsSync(distDirectory)) {
  app.use(express.static(distDirectory));
  app.use((request, response, next) => {
    if (request.method !== "GET" || request.path.startsWith("/api/")) {
      next();
      return;
    }

    response.sendFile(path.join(distDirectory, "index.html"));
  });
}
app.use((error, _request, response, _next) => {
  if (error?.type === "entity.too.large") {
    response.status(413).json({
      error: "The selected images are too large. Use images smaller than 12 MB each.",
    });
    return;
  }

  console.error("Unexpected server error", error);
  response.status(500).json({
    error: "CardPilot encountered an unexpected error.",
  });
});

export { app };

if (process.argv[1] && path.resolve(process.argv[1]) === serverFile) {
  app.listen(port, () => {
    console.log(`CardPilot server listening on http://localhost:${port}`);
    if (!process.env.OPENAI_API_KEY) {
      console.log(
        "OPENAI_API_KEY is not set; the app will show setup guidance when identification is requested.",
      );
    }
    if (!ebayConfigured) {
      console.log(
        "EBAY_CLIENT_ID or EBAY_CLIENT_SECRET is not set; eBay image search is disabled.",
      );
    }
    if (!soldComps) {
      console.log(
        "THE_CARD_API_KEY is not set; completed-sales comparisons are disabled.",
      );
    }
    if (!pokemonTcgApiKey) {
      console.log(
        "POKEMON_TCG_API_KEY is not set; Pokémon catalog search will use reduced unauthenticated limits.",
      );
    }
    if (process.env.EBAY_SCHEDULER_SECRET && cloudServices) {
      const scheduler = setInterval(() => void runDueEbaySchedules().catch((error) => console.error("Scheduled eBay worker failed", error)), 60_000);
      scheduler.unref();
      const repricer = setInterval(() => void runAutopilotRepricing().catch((error) => console.error("Automatic eBay repricing failed", error)), 6 * 60 * 60 * 1000);
      repricer.unref();
    }
  });
}
