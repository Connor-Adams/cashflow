import { Router, type Request } from 'express';
import { Op } from 'sequelize';
import { currentAuth } from '../auth/middleware';
import { visibleTransactionWhere } from '../auth/scope';
import { runTransferContactLink, isTransferLinkRunning } from '../import/transferContactLink';
import { Transaction } from '../models';

const router = Router();

/**
 * Matching runs over the household's transfers, because contacts and their
 * ledgers are shared. The ones left for a manual pick are listed by merchant,
 * so the caller gets only those they may see.
 */
async function linkTransfers(req: Request, options: { dryRun: boolean }) {
  const result = await runTransferContactLink({ householdId: currentAuth(req).household.id, ...options });
  const rows = await Transaction.findAll({
    where: { ...visibleTransactionWhere(req), id: { [Op.in]: result.ambiguous.map((a) => a.txnId) } },
    attributes: ['id'],
  });
  const visible = new Set(rows.map((t) => t.id));
  return { ...result, ambiguous: result.ambiguous.filter((a) => visible.has(a.txnId)) };
}

router.get('/status', (req, res) => {
  const { household } = currentAuth(req);
  res.json({ running: isTransferLinkRunning(household.id) });
});

router.post('/preview', async (req, res, next) => {
  try {
    res.json(await linkTransfers(req, { dryRun: true }));
  } catch (e) {
    next(e);
  }
});

router.post('/commit', async (req, res, next) => {
  try {
    const { household } = currentAuth(req);
    if (isTransferLinkRunning(household.id)) {
      res.status(409).json({ error: 'Transfer link already running for this household' });
      return;
    }
    res.json(await linkTransfers(req, { dryRun: false }));
  } catch (e) {
    next(e);
  }
});

export default router;
