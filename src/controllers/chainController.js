const chainService = require('../services/chainService');
const logger = require('../utils/logger');

exports.getAllChains = async (req, res) => {
    try {
        const { category, network } = req.query;
        logger.debug('Fetching all chains with filters', { category, network });

        const filters = {};
        if (category) filters.category = category;
        if (network) filters.network = network;

        const chains = await chainService.getAllChains(filters);

        // Note: X-Chain and P-Chain are already excluded from l1-registry
        // No need to filter here (previous filter accidentally excluded C-Chain due to substring match bug)

        logger.debug('Chains fetched successfully', {
            count: chains?.length || 0,
            filters
        });

        res.json(chains || []);
    } catch (error) {
        logger.error('Error in getAllChains', { message: error.message, stack: error.stack });
        res.status(500).json({
            error: 'Failed to fetch chains',
            message: error.message,
            stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
        });
    }
};

exports.getChainById = async (req, res) => {
    try {
        const chain = await chainService.getChainById(req.params.chainId);
        res.json(chain);
    } catch (error) {
        if (error.message === 'Chain not found') {
            res.status(404).json({ error: error.message });
        } else {
            res.status(500).json({ error: error.message });
        }
    }
};

// Get all unique categories
exports.getAllCategories = async (req, res) => {
    try {
        logger.debug('Fetching all categories');
        const categories = await chainService.getAllCategories();

        logger.debug('Categories fetched successfully', {
            count: categories?.length || 0
        });

        res.json(categories || []);
    } catch (error) {
        logger.error('Error in getAllCategories', { message: error.message, stack: error.stack });
        res.status(500).json({
            error: 'Failed to fetch categories',
            message: error.message,
            stack: process.env.NODE_ENV === 'development' ? error.stack : undefined
        });
    }
};
