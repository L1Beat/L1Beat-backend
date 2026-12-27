const express = require('express');
const router = express.Router();
const chainController = require('../controllers/chainController');
const { validate, validators } = require('../utils/validationMiddleware');

router.get('/chains', chainController.getAllChains);
router.get('/chains/categories', chainController.getAllCategories);
router.get('/chains/:chainId', validate(validators.getChainById), chainController.getChainById);

module.exports = router;
