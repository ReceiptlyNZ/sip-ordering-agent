const { FieldValue } = require('firebase-admin/firestore');

const COST_PER_TOKEN = 4 / 1_000_000;

function createUsageRecorder(db, { fieldValue = FieldValue } = {}) {
  return async function recordUsage(clientId, model, metadata) {
    const tokens = metadata?.totalTokenCount;
    if (!Number.isSafeInteger(tokens) || tokens < 0) {
      throw new Error('Gemini Live returned invalid usage token metadata');
    }
    if (tokens === 0) return;
    const cost = Number((tokens * COST_PER_TOKEN).toFixed(8));
    const summary = db.collection('Clients').doc(clientId).collection('AITokens').doc('summary');
    const history = summary.collection('history').doc();
    const timestamp = new Date();
    await db.runTransaction(async (transaction) => {
      const existing = await transaction.get(history);
      if (existing.exists) return;
      transaction.set(summary, {
        totalTokensUsed: fieldValue.increment(tokens),
        monthlyTokens: fieldValue.increment(tokens),
        estimatedCost: fieldValue.increment(cost),
        lastUpdated: fieldValue.serverTimestamp(),
      }, { merge: true });
      transaction.create(history, {
        timestamp, tokens, cost, operation: 'sip_call', userId: 'system', model,
      });
    });
  };
}

module.exports = { createUsageRecorder };
