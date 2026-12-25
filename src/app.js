require('dotenv').config();
const express = require('express');
const cors = require('cors');
const cron = require('node-cron');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const pLimit = require('p-limit');
const mongoose = require('mongoose');
const axios = require('axios');
const config = require('./config/config');
const connectDB = require('./config/db');
const chainRoutes = require('./routes/chainRoutes');
const Chain = require('./models/chain');
const chainService = require('./services/chainService');
const tpsRoutes = require('./routes/tpsRoutes');
const tpsService = require('./services/tpsService');
const rpcMetricsService = require('./services/rpcMetricsService');
const indexerMetricsService = require('./services/indexerMetricsService');
const treasuryService = require('./services/treasuryService');
const TPS = require('./models/tps');
const activeAddressesRoutes = require('./routes/activeAddressesRoutes');
const activeAddressesService = require('./services/activeAddressesService');
const txCountRoutes = require('./routes/txCountRoutes');
const txCountService = require('./services/txCountService');
const maxTpsRoutes = require('./routes/maxTpsRoutes');
const maxTpsService = require('./services/maxTpsService');
const cumulativeTxCountRoutes = require('./routes/cumulativeTxCountRoutes');
const gasUsedRoutes = require('./routes/gasUsedRoutes');
const gasUsedService = require('./services/gasUsedService');
const avgGasPriceRoutes = require('./routes/avgGasPriceRoutes');
const avgGasPriceService = require('./services/avgGasPriceService');
const feesPaidRoutes = require('./routes/feesPaidRoutes');
const metricsRoutes = require('./routes/metricsRoutes');
const treasuryRoutes = require('./routes/treasuryRoutes');
const publicApiRoutes = require('./routes/publicApiRoutes');
const feesPaidService = require('./services/feesPaidService');
const teleporterRoutes = require('./routes/teleporterRoutes');
const validatorRoutes = require('./routes/validatorRoutes');
const logger = require('./utils/logger');
const blogRoutes = require('./routes/blogRoutes');
const authorRoutes = require('./routes/authorRoutes');
const authorService = require('./services/authorService');
const substackService = require('./services/substackService');

// Process-level error handlers
process.on('unhandledRejection', (reason, promise) => {
    logger.error('Unhandled Promise Rejection:', {
        reason: reason instanceof Error ? { message: reason.message, stack: reason.stack } : reason,
    });
});

process.on('uncaughtException', (error) => {
    logger.error('Uncaught Exception - shutting down:', {
        message: error.message,
        stack: error.stack,
    });
    process.exit(1);
});

const app = express();

// Trust proxy in production (the app runs behind a reverse proxy / load
// balancer on DigitalOcean).
if (config.isProduction) {
  logger.info('Running behind a proxy, setting trust proxy to true');
  app.set('trust proxy', 1);
}

// Add debugging logs
logger.info('Starting server', {
  environment: config.env,
  mongoDbUri: config.isProduction
    ? 'PROD URI is set: ' + !!process.env.PROD_MONGODB_URI
    : 'DEV URI is set: ' + !!process.env.DEV_MONGODB_URI
});

// Environment-specific configurations
const isDevelopment = config.env === 'development';

// Add security headers
app.use(helmet());

// Rate limiting middleware
const apiLimiter = rateLimit(config.rateLimit);

// Apply rate limiting to all API routes
app.use('/api', apiLimiter);

// Public versioned API, open to any origin. Mounted before the site's CORS
// allowlist below so that never applies to it.
app.use('/api/v1', publicApiRoutes);

// CORS middleware with environment-aware settings
const corsOrigins = config.cors.origin;
logger.info('Using CORS settings', { 
  environment: config.env,
  origins: corsOrigins,
  frontendUrl: process.env.FRONTEND_URL 
});

app.use(cors({
  origin: (origin, callback) => {
    // Allow requests with no origin (like mobile apps or Postman)
    if (!origin) return callback(null, true);
    
    // Check if origin is in allowed list
    if (corsOrigins.includes(origin)) {
      return callback(null, true);
    }
    
    // Allow localhost and container-based origins in development
    if (config.env === 'development' && origin.includes('localhost')) {
      return callback(null, true);
    }
    
    // Allow Bolt.new webcontainer URLs
    if (origin.match(/^https:\/\/.*\.webcontainer-api\.io$/)) {
      return callback(null, true);
    }
    
    // Log blocked origins for debugging. Answer without CORS headers so the
    // browser blocks the response, instead of failing the request with a 500.
    logger.warn('CORS blocked origin:', { origin, allowedOrigins: corsOrigins });
    callback(null, false);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'X-Requested-With',
    'Accept',
    'Origin',
    'Cache-Control'
  ]
}));

app.use(express.json({ limit: '1mb' }));

// Health check endpoint - MUST be before DB connection for deployment health checks
// Liveness: is the process up and serving? Always 200 while running. MongoDB
// state is reported for visibility but does not affect liveness. Kept cheap
// (no external I/O) so uptime checks can hit it frequently.
app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    dependencies: {
      mongodb: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected'
    }
  });
});

// Readiness: should this instance receive traffic right now? Returns 503 when
// MongoDB is not connected so a load balancer can drain it. Still cheap — only
// inspects the local connection state, no external I/O.
app.get('/health/ready', (req, res) => {
  const mongoConnected = mongoose.connection.readyState === 1;
  res.status(mongoConnected ? 200 : 503).json({
    status: mongoConnected ? 'ok' : 'not_ready',
    timestamp: new Date().toISOString(),
    dependencies: {
      mongodb: mongoConnected ? 'connected' : 'disconnected'
    }
  });
});

// Deep dependency probe. Actively pings external APIs, so it is intentionally
// kept off the main /health path to avoid latency and burning rate limits on
// every uptime check. Call this on demand or from a low-frequency monitor.
// Cache the deep probe briefly so this endpoint can't be used to hammer the
// upstream APIs (and burn the rate budget the cron jobs depend on): the outbound
// probes run at most once per TTL regardless of request volume.
const DEP_HEALTH_TTL_MS = 30 * 1000;
let depHealthCache = null; // { expiresAt, statusCode, body }

app.get('/health/dependencies', async (req, res) => {
  if (depHealthCache && depHealthCache.expiresAt > Date.now()) {
    return res.status(depHealthCache.statusCode).json({ ...depHealthCache.body, cached: true });
  }

  const probe = async (name, url) => {
    if (!url) return { name, status: 'unconfigured' };
    const startedAt = Date.now();
    try {
      const response = await axios.get(url, {
        timeout: 5000,
        // Resolve on any status so we can classify it ourselves below rather
        // than treating a 5xx as a thrown error.
        validateStatus: () => true
      });
      const latencyMs = Date.now() - startedAt;
      // A 5xx means the upstream is reachable but degraded/erroring — exactly the
      // condition that breaks the cron metric updates — so report it as degraded.
      // A <500 response (incl. a 404 on the API root) just means it's serving.
      if (response.status >= 500) {
        return { name, status: 'degraded', httpStatus: response.status, latencyMs };
      }
      return { name, status: 'reachable', httpStatus: response.status, latencyMs };
    } catch (error) {
      return { name, status: 'unreachable', error: error.message };
    }
  };

  const mongoConnected = mongoose.connection.readyState === 1;
  const [glacier, metrics] = await Promise.all([
    probe('glacier', config.api && config.api.glacier && config.api.glacier.baseUrl),
    probe('metrics', config.api && config.api.metrics && config.api.metrics.baseUrl)
  ]);

  // 'unconfigured' counts as unhealthy: GLACIER_API_BASE / METRICS_API_BASE are
  // required, so a missing base URL is a real misconfiguration, not "fine".
  const healthy = mongoConnected &&
    glacier.status === 'reachable' &&
    metrics.status === 'reachable';

  const body = {
    status: healthy ? 'ok' : 'degraded',
    timestamp: new Date().toISOString(),
    dependencies: {
      mongodb: mongoConnected ? 'connected' : 'disconnected',
      glacier,
      metrics
    }
  };
  const statusCode = healthy ? 200 : 503;

  depHealthCache = { expiresAt: Date.now() + DEP_HEALTH_TTL_MS, statusCode, body };
  res.status(statusCode).json(body);
});

// Single initialization point for data updates
const initializeDataUpdates = async () => {
  logger.info(`[${config.env}] Initializing data updates at ${new Date().toISOString()}`);

  try {
    // First, load the registry
    logger.info('[REGISTRY] Loading l1-registry data...');
    const registryService = require('./services/registryService');
    const registryChains = await registryService.loadAllChains();
    logger.info(`[REGISTRY] Loaded ${registryChains.length} chains from l1-registry`);

    // Sync registry data to database
    logger.info('[REGISTRY] Syncing registry data to database...');
    await registryService.syncToDatabase(Chain);
    logger.info('[REGISTRY] Registry sync complete');

    // Fetch validators from Glacier for registry chains
    logger.info('[GLACIER] Fetching validators for registry chains...');
    const dbChains = await Chain.find({ 'registryMetadata.source': 'l1-registry' });
    logger.info(`[GLACIER] Found ${dbChains.length} registry chains to update validators for`);

    // Process chains in parallel with concurrency limit
    const initLimit = pLimit(15); // Process 15 chains concurrently
    const initStartTime = Date.now();

    const initPromises = dbChains.map(dbChain =>
      initLimit(async () => {
        try {
          // Only fetch validators, don't update chain metadata
          if (dbChain.subnetId) {
            logger.debug(`[GLACIER] Fetching validators for ${dbChain.chainName} (${dbChain.subnetId})`);
            const validators = await chainService.fetchValidators(dbChain.subnetId, dbChain.evmChainId);

            if (validators && validators.length > 0) {
              await chainService.updateValidatorsOnly(dbChain.subnetId, validators);
              logger.info(`[GLACIER] Updated ${validators.length} validators for ${dbChain.chainName}`);
            }
          }

          // Fetch metrics if evmChainId is available
          const chainIdForTps = dbChain.evmChainId;
          if (chainIdForTps && /^\d+$/.test(String(chainIdForTps))) {
            const id = String(chainIdForTps);
            logger.debug(`[METRICS] Fetching metrics for ${dbChain.chainName} (evmChainId: ${id})`);

            // Independent fetches run concurrently. Daily txCount is included
            // because TPS is derived from it (no separate TPS fetch). A 404
            // drops any stale TPS series instead of writing 0.00.
            const txCountUpdate = txCountService.updateTxCountData(id);
            await Promise.all([
              tpsService.updateCumulativeTxCount(id),
              txCountUpdate,
              gasUsedService.updateGasUsedData(id),
              avgGasPriceService.updateAvgGasPriceData(id),
              feesPaidService.updateFeesPaidData(id)
            ]);
            await tpsService.syncDerivedTps(id, await txCountUpdate);

            logger.info(`[INIT] Completed all metrics for ${dbChain.chainName}`);
          } else {
            logger.debug(`Skipping TPS/TxCount fetch for chain ${dbChain.chainName} - no valid numeric evmChainId`);
          }
          
          return { success: true, chain: dbChain.chainName };
        } catch (error) {
          logger.error(`[GLACIER] Error updating validators/metrics for ${dbChain.chainName}:`, {
            message: error.message,
            chainId: dbChain.chainId
          });
          return { success: false, chain: dbChain.chainName, error: error.message };
        }
      })
    );

    const results = await Promise.allSettled(initPromises);
    const successes = results.filter(r => r.status === 'fulfilled' && r.value?.success).length;
    const failures = results.filter(r => r.status === 'rejected' || (r.status === 'fulfilled' && !r.value?.success)).length;
    
    const initDuration = ((Date.now() - initStartTime) / 1000).toFixed(2);
    logger.info(`[INIT] Completed initial data load for ${dbChains.length} chains in ${initDuration}s (${successes} succeeded, ${failures} failed)`);

    // Verify chains were saved
    const savedChains = await Chain.find();
    logger.info('Chains in database:', {
      count: savedChains.length,
      registryChains: savedChains.filter(c => c.registryMetadata?.source === 'l1-registry').length
    });

    // Initialize default authors from config
    logger.info('[AUTHOR INIT] Initializing default authors...');
    try {
      await authorService.initializeDefaultAuthors();
      logger.info('[AUTHOR INIT] Default authors initialization completed');
    } catch (error) {
      logger.error('[AUTHOR INIT] Error initializing default authors:', {
        message: error.message,
        stack: error.stack
      });
    }

    // Initial blog sync
    logger.info('[BLOG INIT] Updating initial blog data...');
    try {
      await substackService.syncArticles('initial-sync');
      logger.info('[BLOG INIT] Blog data initialization completed');
    } catch (error) {
      logger.error('[BLOG INIT] Error initializing blog data:', {
        message: error.message,
        stack: error.stack
      });
    }

    // Initial teleporter data update
    logger.info('[TELEPORTER INIT] Updating initial daily teleporter data...');
    const teleporterService = require('./services/teleporterService');
    await teleporterService.updateTeleporterData();

    // Initialize weekly data if needed
    if (config.initWeeklyData) {
      logger.info('[TELEPORTER INIT] Initializing weekly teleporter data...');
      (async () => {
        try {
          // Update weekly data
          await teleporterService.updateWeeklyData();
          logger.info('[TELEPORTER INIT] Weekly data initialization completed');
        } catch (error) {
          logger.error('[TELEPORTER INIT] Error initializing weekly data:', {
            message: error.message,
            stack: error.stack
          });
        }
      })();
    }

  } catch (error) {
    logger.error('Initialization error:', error);
  }

  // Set up scheduled updates for both production and development
  logger.info('Setting up update schedules...');

  // Chain and TPS updates every hour
  cron.schedule(config.cron.chainUpdate, async () => {
    const cronStartTime = Date.now();
    try {
      logger.info(`[CRON] Starting scheduled validator and metrics update at ${new Date().toISOString()}`);

      // Fetch registry chains from database
      const dbChains = await Chain.find({ 'registryMetadata.source': 'l1-registry' });
      logger.info(`[CRON] Found ${dbChains.length} registry chains to update`);

      // Process chains in parallel with concurrency limit
      const limit = pLimit(15); // Process 15 chains concurrently

      const updatePromises = dbChains.map(dbChain =>
        limit(async () => {
          try {
            // Only fetch validators from Glacier, don't update chain metadata
            if (dbChain.subnetId) {
              const validators = await chainService.fetchValidators(dbChain.subnetId, dbChain.evmChainId);

              if (validators && validators.length > 0) {
                await chainService.updateValidatorsOnly(dbChain.subnetId, validators);
              }
            }

            // Update all metrics if evmChainId is available
            const chainIdForTps = dbChain.evmChainId;
            if (chainIdForTps && /^\d+$/.test(String(chainIdForTps))) {
              const id = String(chainIdForTps);

              // These metrics each fetch independently and own a separate rate
              // limit budget, so run them concurrently rather than one-by-one.
              const txCountUpdate = txCountService.updateTxCountData(id);
              const metricResults = await Promise.all([
                maxTpsService.updateMaxTpsData(id),
                tpsService.updateCumulativeTxCount(id),
                txCountUpdate,
                activeAddressesService.updateActiveAddressesData(id),
                gasUsedService.updateGasUsedData(id),
                avgGasPriceService.updateAvgGasPriceData(id),
                feesPaidService.updateFeesPaidData(id)
              ]);

              // TPS is derived from the daily txCount fetched just above, so it
              // runs after txCountService has stored it (no extra API call).
              // A 404 removes a stale 0.00 series instead of rewriting it.
              const tpsResult = await tpsService.syncDerivedTps(id, await txCountUpdate);

              // Surface metric-level failures instead of always reporting
              // success: the metric services return { success: false } (they do
              // not throw) when every retry fails.
              const failed = [...metricResults, tpsResult].filter(r => r && r.success === false);
              if (failed.length > 0) {
                logger.warn(`[CRON] ${dbChain.chainName}: ${failed.length} of 8 metric updates failed`, {
                  errors: failed.map(r => r.error).filter(Boolean)
                });
                return { success: false, chain: dbChain.chainName, failedMetrics: failed.length };
              }
            }

            logger.info(`[CRON] Successfully updated ${dbChain.chainName}`);
            return { success: true };
          } catch (error) {
            logger.error(`[CRON] Error updating ${dbChain.chainName}:`, {
              message: error.message,
              subnetId: dbChain.subnetId
            });
            return { success: false };
          }
        })
      );

      const results = await Promise.allSettled(updatePromises);
      const successCount = results.filter(r => r.status === 'fulfilled' && r.value && r.value.success).length;
      const failureCount = results.filter(r => r.status === 'rejected' || (r.status === 'fulfilled' && (!r.value || !r.value.success))).length;

      const cronDuration = ((Date.now() - cronStartTime) / 1000 / 60).toFixed(2);
      logger.info(`[CRON] Completed update cycle in ${cronDuration} minutes (${successCount} succeeded, ${failureCount} failed)`);
      logger.info(`[CRON] Updated ${successCount} chains with validators, TPS, Max TPS, TxCount, Active Addresses, Gas Used, Avg Gas Price, and Fees Paid data`);
    } catch (error) {
      const cronDuration = ((Date.now() - cronStartTime) / 1000 / 60).toFixed(2);
      logger.error(`[CRON] Validator/Metrics update failed after ${cronDuration} minutes:`, error);
    }
  });

  // Teleporter data updates every hour
  cron.schedule(config.cron.teleporterUpdate, async () => {
    try {
      logger.info(`[CRON TELEPORTER DAILY] Starting scheduled daily teleporter update at ${new Date().toISOString()}`);
      const teleporterService = require('./services/teleporterService');
      await teleporterService.updateTeleporterData();
      logger.info('[CRON TELEPORTER DAILY] Daily teleporter update completed');
    } catch (error) {
      logger.error('[CRON TELEPORTER DAILY] Daily teleporter update failed:', error);
    }
  });

  // Blog RSS sync every 12 hours
  cron.schedule(config.cron.blogSync, async () => {
    try {
      logger.info(`[CRON BLOG] Starting scheduled blog sync at ${new Date().toISOString()}`);
      const result = await substackService.syncArticles('scheduled-sync');
      logger.info('[CRON BLOG] Blog sync completed:', result);
    } catch (error) {
      logger.error('[CRON BLOG] Blog sync failed:', error);
    }
  });

  // C-Chain metrics from the indexer.
  cron.schedule('10 * * * *', async () => {
    try {
      await indexerMetricsService.updateCChain();
    } catch (error) {
      logger.error('[CRON Indexer Metrics] Run failed:', error);
    }
  });

  // Daily metrics from chain RPCs for chains the metrics API doesn't cover.
  // At :15 so it runs after the hourly metrics update has flagged those chains.
  cron.schedule('15 * * * *', async () => {
    try {
      await rpcMetricsService.updateAllChains();
    } catch (error) {
      logger.error('[CRON RPC Metrics] Run failed:', error);
    }
  });

  // AVAX treasuries and ETFs every 6 hours; ETFs publish holdings daily.
  cron.schedule('20 */6 * * *', async () => {
    try {
      await treasuryService.updateAll();
    } catch (error) {
      logger.error('[CRON Treasuries] Update failed:', error);
    }
  });

  // Weekly teleporter data updates once a day
  cron.schedule('0 0 * * *', async () => {
    try {
      logger.info(`[CRON TELEPORTER WEEKLY] Starting scheduled weekly teleporter update at ${new Date().toISOString()}`);
      const teleporterService = require('./services/teleporterService');

      // Check if there's already an update in progress
      const { TeleporterUpdateState, TeleporterMessage } = require('./models/teleporterMessage');
      const existingUpdate = await TeleporterUpdateState.findOne({
        updateType: 'weekly',
        state: 'in_progress'
      });

      if (existingUpdate) {
        logger.info('[CRON TELEPORTER WEEKLY] Weekly teleporter update already in progress, skipping scheduled update');
        return;
      }

      await teleporterService.updateWeeklyData();
      logger.info('[CRON TELEPORTER WEEKLY] Weekly teleporter update completed');
    } catch (error) {
      logger.error('[CRON TELEPORTER WEEKLY] Weekly teleporter update failed:', error);
    }
  });

  // Registry sync once a day at 3 AM
  cron.schedule('0 3 * * *', async () => {
    try {
      logger.info(`[CRON REGISTRY] Starting scheduled registry sync at ${new Date().toISOString()}`);
      const registryService = require('./services/registryService');
      const registryChains = await registryService.loadAllChains();
      await registryService.syncToDatabase(Chain);
      logger.info(`[CRON REGISTRY] Registry sync completed - synced ${registryChains.length} chains`);
    } catch (error) {
      logger.error('[CRON REGISTRY] Registry sync failed:', error);
    }
  });
};

// Call initialization after DB connection (skip in test mode)
const isTestMode = process.env.NODE_ENV === 'test';
connectDB().then(async () => {
  if (!isTestMode) {
    try {
      // Remove legacy chains that shouldn't be in the API
      await removeLegacyChains();

      // Ensure unique indexes exist (migrates old non-unique collections)
      // This is critical - without unique index, concurrent updates can corrupt data
      await ensureTeleporterUniqueIndex();

      // First, check for and fix any stale teleporter updates
      await fixStaleUpdates();

      // Then continue with normal initialization
      initializeDataUpdates();

      // Treasuries don't depend on the chain data; refresh them right away so
      // a restart doesn't leave the day without a snapshot.
      treasuryService.updateAll().catch(error => logger.error('[Treasuries] Startup update failed:', error));
    } catch (error) {
      logger.error('Critical startup error:', error.message);
      process.exit(1);
    }
  } else {
    logger.info('Skipping background data updates in test mode');
  }
});

/**
 * Remove legacy chains (X-Chain, P-Chain) that should not be in the L1 API
 */
async function removeLegacyChains() {
  try {
    const Chain = require('./models/chain');
    const result = await Chain.deleteMany({
      chainName: { $in: ['X-Chain', 'P-Chain'] }
    });
    
    if (result.deletedCount > 0) {
      logger.info(`Removed ${result.deletedCount} legacy chains (X-Chain/P-Chain) from database`);
    }
  } catch (error) {
    logger.error('Error removing legacy chains:', error);
  }
}

/**
 * Helper function to ensure unique index on updateType exists
 * This handles migration for existing collections that might have duplicates
 * Uses a retry loop to handle potential race conditions during cleanup
 */
async function ensureTeleporterUniqueIndex() {
  const { TeleporterUpdateState } = require('./models/teleporterMessage');
  const maxRetries = 3;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      logger.info(`Verifying TeleporterUpdateState unique index (attempt ${attempt}/${maxRetries})...`);

      // 1. Find and remove duplicates
      const duplicates = await TeleporterUpdateState.aggregate([
        {
          $group: {
            _id: "$updateType",
            count: { $sum: 1 },
            ids: { $push: "$_id" }
          }
        },
        {
          $match: {
            count: { $gt: 1 }
          }
        }
      ]);

      for (const dup of duplicates) {
        logger.warn(`Found duplicates for updateType ${dup._id}, cleaning up...`);
        // Keep the most recently updated one
        const docs = await TeleporterUpdateState.find({ _id: { $in: dup.ids } })
          .sort({ lastUpdatedAt: -1 });
        
        const [keep, ...remove] = docs;
        if (remove.length > 0) {
          await TeleporterUpdateState.deleteMany({ _id: { $in: remove.map(d => d._id) } });
          logger.info(`Removed ${remove.length} duplicate documents for ${dup._id}`);
        }
      }

      // 2. Explicitly sync indexes to ensure unique constraint is applied
      await TeleporterUpdateState.syncIndexes();
      logger.info('TeleporterUpdateState indexes synced successfully');
      return;

    } catch (error) {
      logger.warn(`Error ensuring teleporter unique index (attempt ${attempt}): ${error.message}`);
      
      // If we've exhausted retries, throw to prevent server from running with corrupted state
      if (attempt === maxRetries) {
        logger.error('Failed to ensure unique index after multiple attempts:', error);
        throw new Error(`Critical: Failed to ensure TeleporterUpdateState unique index after ${maxRetries} attempts. ` +
          'Server cannot safely start without this constraint. Manual intervention required.');
      } else {
        // Wait a bit before retrying to let any race conditions settle
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }
  }
}

/**
 * Helper function to check for and fix any stale teleporter updates
 * This ensures we don't get stuck with in_progress updates that never complete
 */
async function fixStaleUpdates() {
  try {
    logger.info('Checking for stale teleporter updates on startup...');

    // Import required models
    const { TeleporterUpdateState } = require('./models/teleporterMessage');

    // Find any in_progress updates
    const inProgressUpdates = await TeleporterUpdateState.find({
      state: 'in_progress'
    });

    // After server restart, ALL in_progress states are stale
    // The processes that owned them are gone - no time-based check needed
    if (inProgressUpdates.length > 0) {
      logger.warn(`Found ${inProgressUpdates.length} in_progress teleporter updates on startup, marking as failed`, {
        updates: inProgressUpdates.map(u => ({
          type: u.updateType,
          startedAt: u.startedAt,
          lastUpdatedAt: u.lastUpdatedAt,
          timeSinceLastUpdate: Math.round((Date.now() - new Date(u.lastUpdatedAt).getTime()) / (60 * 1000)) + ' minutes'
        }))
      });

      // Mark all in_progress updates as failed (their processes are gone after restart)
      for (const update of inProgressUpdates) {
        update.state = 'failed';
        update.lastUpdatedAt = new Date();
        update.error = {
          message: 'Server restarted while update was in progress',
          details: `Update process was terminated by server restart`
        };
        await update.save();
        logger.info(`Marked ${update.updateType} update as failed (server restart)`, {
          startedAt: update.startedAt,
          lastUpdatedAt: update.lastUpdatedAt
        });
      }
    } else {
      logger.info('No in_progress teleporter updates found on startup');
    }
  } catch (error) {
    logger.error('Error checking for stale updates:', error);
  }
}

// Routes
app.use('/api', chainRoutes);
app.use('/api', tpsRoutes);
app.use('/api', maxTpsRoutes);
app.use('/api', activeAddressesRoutes);
app.use('/api', txCountRoutes);
app.use('/api', gasUsedRoutes);
app.use('/api', avgGasPriceRoutes);
app.use('/api', feesPaidRoutes);
app.use('/api', metricsRoutes);
app.use('/api', treasuryRoutes);
app.use('/api', cumulativeTxCountRoutes);
app.use('/api', teleporterRoutes);
app.use('/api', validatorRoutes);
app.use('/api', blogRoutes);
app.use('/api/authors', authorRoutes);

// Cache status endpoint (development only)
if (isDevelopment) {
  const cacheManager = require('./utils/cacheManager');
  app.get('/api/cache/status', (req, res) => {
    res.json({
      stats: cacheManager.getStats(),
      environment: config.env,
      timestamp: new Date().toISOString()
    });
  });
}

// Development-only middleware
if (isDevelopment) {
  app.use((req, res, next) => {
    logger.debug(`${req.method} ${req.path}`, { timestamp: new Date().toISOString() });
    next();
  });
}

// Error handling middleware
app.use((err, req, res, next) => {
  logger.error('Error:', { message: err.message, stack: err.stack, path: req.path });

  // Send proper JSON response
  res.status(500).json({
    error: 'Internal Server Error',
    message: err.message,
    path: req.path
  });
});

// Add catch-all route for undefined routes
app.use('*', (req, res) => {
  logger.warn('Not Found:', { path: req.path, method: req.method });
  res.status(404).json({
    error: 'Not Found',
    message: 'The requested resource was not found',
    path: req.path
  });
});

const PORT = process.env.PORT || 5001;

// Check for required environment variables before starting
const requiredEnvVars = [
  'GLACIER_API_BASE',
  'METRICS_API_BASE'
];

const missingEnvVars = requiredEnvVars.filter(varName => !process.env[varName]);
if (missingEnvVars.length > 0) {
  logger.error('Missing required environment variables:', {
    missing: missingEnvVars.join(', ')
  });
  logger.error('Please check your .env file and make sure these variables are set.');
  // Still allow the server to start (for development convenience)
}

// Export the app so tests (supertest) can mount it without binding a port.
module.exports = app;

// Only bind a port outside of tests (in tests supertest drives the app directly).
const isTest = process.env.NODE_ENV === 'test';
if (!isTest) {
  // HOST defaults to 0.0.0.0; set HOST=127.0.0.1 when running behind a local reverse proxy.
  const server = app.listen(PORT, config.server.host, () => {
    logger.info(`Server running on port ${PORT}`, {
      environment: config.env,
      host: config.server.host,
      port: PORT,
      timestamp: new Date().toISOString()
    });
    logger.info(`Try accessing: http://localhost:${PORT}/api/chains`);
  });

  // Add error handler for the server
  server.on('error', (error) => {
    logger.error('Server error:', { error: error.message, stack: error.stack });
  });

  // Graceful shutdown: stop accepting new connections, then close the DB
  // connection so in-flight work can drain before the process exits.
  let shuttingDown = false;
  const gracefulShutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Received ${signal}, shutting down gracefully...`);

    // Hard limit so a hung connection can't block shutdown indefinitely.
    const forceExit = setTimeout(() => {
      logger.error('Graceful shutdown timed out, forcing exit');
      process.exit(1);
    }, 10000);
    forceExit.unref();

    server.close(async () => {
      logger.info('HTTP server closed, no longer accepting connections');
      try {
        await mongoose.connection.close(false);
        logger.info('MongoDB connection closed');
      } catch (error) {
        logger.error('Error closing MongoDB connection:', { error: error.message });
      } finally {
        clearTimeout(forceExit);
        process.exit(0);
      }
    });
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}
