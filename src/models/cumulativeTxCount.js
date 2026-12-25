const mongoose = require('mongoose');

const cumulativeTxCountSchema = new mongoose.Schema({
  chainId: {
    type: String,
    required: true
  },
  timestamp: {
    type: Number,
    required: true
  },
  value: {
    type: Number,
    required: true
  },
  // As in the other metric models; metricService filters on it.
  source: String,
  lastUpdated: {
    type: Date,
    default: Date.now
  }
});

// Compound index for efficient queries
cumulativeTxCountSchema.index({ chainId: 1, timestamp: 1 }, { unique: true });

module.exports = mongoose.model('CumulativeTxCount', cumulativeTxCountSchema); 