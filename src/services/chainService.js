const Chain = require('../models/chain');
const config = require('../config/config');
const cacheManager = require('../utils/cacheManager');
const logger = require('../utils/logger');


class ChainService {
    // Get all chains with optional filtering
    async getAllChains(filters = {}) {
        try {
            const startTime = Date.now();
            const { category, network } = filters;

            // Build cache key with filters
            const cacheKey = `all_chains_${category || 'all'}_${network || 'all'}`;
            const cachedChains = cacheManager.get(cacheKey);
            if (cachedChains) {
                logger.debug('Returning cached chains data');
                return cachedChains;
            }

            // Build query
            const query = {};
            if (category) {
                query.categories = category;
            }
            if (network) {
                query.network = network;
            }

            const chains = await Chain.aggregate([
                { $match: query },
                {
                    $addFields: {
                        // Ensure chainId is always set (fallback to blockchainId for legacy data)
                        chainId: { $ifNull: ["$chainId", "$blockchainId"] },
                        // Ensure tps is always present
                        tps: { $ifNull: ["$tps", null] },
                        // Ensure cumulativeTxCount is always present
                        cumulativeTxCount: { $ifNull: ["$cumulativeTxCount", null] }
                    }
                },
                {
                    $project: {
                        _id: 0,
                        __v: 0,
                        validators: 0,
                        registryMetadata: 0,
                        assets: 0
                    }
                }
            ]);

            logger.info(`Fetched ${chains.length} chains in ${Date.now() - startTime}ms`);

            // Cache the result for 5 minutes
            cacheManager.set(cacheKey, chains, config.cache.chains);

            return chains;
        } catch (error) {
            logger.error('Error fetching chains:', { error: error.message });
            throw new Error(`Error fetching chains: ${error.message}`);
        }
    }

    // Get chain by ID (tries subnetId, evmChainId, and blockchainId)
    async getChainById(id) {
        try {
            // Check cache first
            const cacheKey = `chain_${id}`;
            const cachedChain = cacheManager.get(cacheKey);
            if (cachedChain) {
                logger.debug(`Returning cached data for chain ${id}`);
                return cachedChain;
            }

            // Build query conditions - only include evmChainId if id is numeric
            const conditions = [
                { subnetId: id },
                { blockchainId: id },
                { chainId: id }
            ];

            // Only search by evmChainId if the id is a valid number
            const numericId = parseInt(id, 10);
            if (!isNaN(numericId) && String(numericId) === String(id)) {
                conditions.push({ evmChainId: numericId });
            }

            let chain = await Chain.findOne({
                $or: conditions
            }).select('-validators').lean();

            if (!chain) {
                throw new Error('Chain not found');
            }

            // Ensure chainId is set (fallback to blockchainId for legacy data)
            if (!chain.chainId && chain.blockchainId) {
                chain.chainId = chain.blockchainId;
            }

            // Cache the result for 5 minutes
            cacheManager.set(cacheKey, chain, config.cache.chains);

            return chain;
        } catch (error) {
            logger.error(`Error fetching chain ${id}:`, { error: error.message });
            throw new Error(`Error fetching chain: ${error.message}`);
        }
    }

    // Get chain by subnet ID (specific lookup - kept for backwards compatibility)
    async getChainBySubnetId(subnetId) {
        try {
            // Check cache first
            const cacheKey = `chain_subnet_${subnetId}`;
            const cachedChain = cacheManager.get(cacheKey);
            if (cachedChain) {
                logger.debug(`Returning cached data for chain with subnetId ${subnetId}`);
                return cachedChain;
            }

            const chain = await Chain.findOne({ subnetId }).select('-validators').lean();
            if (!chain) {
                throw new Error('Chain not found');
            }

            // Cache the result for 5 minutes
            cacheManager.set(cacheKey, chain, config.cache.chains);

            return chain;
        } catch (error) {
            logger.error(`Error fetching chain ${subnetId}:`, { error: error.message });
            throw new Error(`Error fetching chain: ${error.message}`);
        }
    }

    // Get all unique categories
    async getAllCategories() {
        try {
            const cacheKey = 'all_categories';
            const cachedCategories = cacheManager.get(cacheKey);
            if (cachedCategories) {
                logger.debug('Returning cached categories');
                return cachedCategories;
            }

            const categories = await Chain.distinct('categories');
            const sortedCategories = categories.filter(cat => cat).sort();

            cacheManager.set(cacheKey, sortedCategories, config.cache.chains);
            return sortedCategories;
        } catch (error) {
            logger.error('Error fetching categories:', { error: error.message });
            throw new Error(`Error fetching categories: ${error.message}`);
        }
    }
}

module.exports = new ChainService();
