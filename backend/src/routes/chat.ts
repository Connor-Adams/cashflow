import { Router } from 'express';
import { Op } from 'sequelize';
import { ChatThread, ChatMessage, ChatProposal, Contact } from '../models';
import { currentAuth } from '../auth/middleware';
import { runChatTurn } from '../ai/chat/loop';
import { defaultCurrency } from '../config/env';
import { writeSseHeaders, writeSseEvent } from '../ai/chat/sse';
import { applyProposal, type ApplyError } from '../ai/chat/proposals';
import { perThreadMessageLimiter } from './chatRateLimit';
import { isUserOverBudget } from '../ai/chat/tokenBudget';

const router = Router();

function parseId(s: string): number | null {
  const n = parseInt(s, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// GET /api/chat/threads — list non-archived threads for current user
router.get('/threads', async (req, res, next) => {
  try {
    const { user } = currentAuth(req);
    const threads = await ChatThread.findAll({
      where: { userId: user.id, archivedAt: { [Op.is]: null } },
      order: [
        ['lastMessageAt', 'DESC'],
        ['id', 'DESC'],
      ],
      limit: 200,
    });
    res.json(threads.map((t) => t.toJSON()));
  } catch (e) {
    next(e);
  }
});

// POST /api/chat/threads — create a new thread (title optional)
router.post('/threads', async (req, res, next) => {
  try {
    const { user } = currentAuth(req);
    const b = (req.body || {}) as { title?: unknown };
    const title =
      typeof b.title === 'string' && b.title.trim().length > 0
        ? b.title.trim().slice(0, 256)
        : null;
    const row = await ChatThread.create({
      userId: user.id,
      title,
      archivedAt: null,
      lastMessageAt: null,
    });
    res.status(201).json(row.toJSON());
  } catch (e) {
    next(e);
  }
});

// GET /api/chat/threads/:id — one thread with its messages
router.get('/threads/:id', async (req, res, next) => {
  try {
    const { user } = currentAuth(req);
    const id = parseId(req.params.id);
    if (id == null) {
      res.status(400).json({ error: 'invalid id' });
      return;
    }
    const thread = await ChatThread.findOne({
      where: { id, userId: user.id },
    });
    if (!thread) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const messages = await ChatMessage.findAll({
      where: { threadId: id },
      order: [['id', 'ASC']],
    });
    const proposals = await ChatProposal.findAll({
      where: { threadId: id },
      order: [['id', 'ASC']],
    });
    res.json({
      thread: thread.toJSON(),
      messages: messages.map((m) => m.toJSON()),
      proposals: proposals.map((p) => p.toJSON()),
    });
  } catch (e) {
    next(e);
  }
});

// PATCH /api/chat/threads/:id — rename / archive / unarchive
router.patch('/threads/:id', async (req, res, next) => {
  try {
    const { user } = currentAuth(req);
    const id = parseId(req.params.id);
    if (id == null) {
      res.status(400).json({ error: 'invalid id' });
      return;
    }
    const row = await ChatThread.findOne({ where: { id, userId: user.id } });
    if (!row) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const b = (req.body || {}) as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(b, 'title')) {
      const t = b.title;
      if (t == null) {
        row.set('title', null);
      } else if (typeof t === 'string') {
        row.set('title', t.trim().slice(0, 256));
      } else {
        res.status(400).json({ error: 'title must be string or null' });
        return;
      }
    }
    if (Object.prototype.hasOwnProperty.call(b, 'archived')) {
      const a = b.archived;
      if (typeof a !== 'boolean') {
        res.status(400).json({ error: 'archived must be boolean' });
        return;
      }
      row.set('archivedAt', a ? new Date() : null);
    }
    await row.save();
    res.json(row.toJSON());
  } catch (e) {
    next(e);
  }
});

// DELETE /api/chat/threads/:id — hard delete (FKs cascade)
router.delete('/threads/:id', async (req, res, next) => {
  try {
    const { user } = currentAuth(req);
    const id = parseId(req.params.id);
    if (id == null) {
      res.status(400).json({ error: 'invalid id' });
      return;
    }
    const row = await ChatThread.findOne({ where: { id, userId: user.id } });
    if (!row) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    await row.destroy();
    res.status(204).send();
  } catch (e) {
    next(e);
  }
});

// POST /api/chat/threads/:id/messages — stream a chat turn via SSE
router.post('/threads/:id/messages', perThreadMessageLimiter, async (req, res, next) => {
  try {
    const { user, household } = currentAuth(req);
    const id = parseId(req.params.id);
    if (id == null) {
      res.status(400).json({ error: 'invalid id' });
      return;
    }
    const thread = await ChatThread.findOne({ where: { id, userId: user.id } });
    if (!thread) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const b = (req.body || {}) as { message?: unknown };
    if (typeof b.message !== 'string' || b.message.trim().length === 0) {
      res.status(400).json({ error: 'message is required (non-empty string)' });
      return;
    }
    const userMessage = b.message.trim().slice(0, 20_000);

    // Per-day per-user token budget (Task 14). Hard 429 when exceeded.
    const budget = await isUserOverBudget(user.id);
    if (budget.over) {
      res.status(429).json({
        error: 'daily_token_budget_exceeded',
        used: budget.used,
        budget: budget.budget,
      });
      return;
    }

    // Build prompt context
    const contacts = await Contact.findAll({
      where: { householdId: household.id },
      order: [['id', 'ASC']],
    });
    const promptContext = {
      todayIso: new Date().toISOString().slice(0, 10),
      defaultCurrency,
      contacts: contacts.map((c) => {
        const j = c.toJSON() as { id: number; name: string };
        return { id: j.id, name: j.name, currency: null };
      }),
    };

    writeSseHeaders(res);
    // Wire abort: if client disconnects, abort the upstream OpenAI request.
    const ac = new AbortController();
    req.on('close', () => ac.abort());

    try {
      for await (const ev of runChatTurn({
        thread,
        userMessage,
        userId: user.id,
        householdId: household.id,
        promptContext,
        signal: ac.signal,
      })) {
        writeSseEvent(res, ev.type, ev);
        if (ev.type === 'assistant_done' || ev.type === 'error') {
          res.end();
          return;
        }
      }
      res.end();
    } catch (e) {
      writeSseEvent(res, 'error', { message: (e as Error).message });
      res.end();
    }
  } catch (e) {
    next(e);
  }
});

const APPLY_ERROR_STATUS: Record<ApplyError['code'], number> = {
  not_found: 404,
  not_pending: 409,
  expired: 409,
  count_drifted: 409,
  invalid: 422,
};

router.post('/proposals/:id/apply', async (req, res, next) => {
  try {
    const { user, household } = currentAuth(req);
    const id = parseId(req.params.id);
    if (id == null) {
      res.status(400).json({ error: 'invalid id' });
      return;
    }
    // Scope: proposal must belong to one of the user's threads.
    const proposal = await ChatProposal.findOne({ where: { id } });
    if (!proposal) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const thread = await ChatThread.findOne({
      where: { id: proposal.threadId, userId: user.id },
    });
    if (!thread) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const result = await applyProposal(id, {
      userId: user.id,
      householdId: household.id,
      threadId: proposal.threadId,
      messageId: proposal.messageId,
    });
    if (result.ok) {
      res.json({ status: result.status, result: result.result });
      return;
    }
    res.status(APPLY_ERROR_STATUS[result.code]).json({
      error: result.code,
      message: result.message,
      ...(result.extra ?? {}),
    });
  } catch (e) {
    next(e);
  }
});

router.post('/proposals/:id/reject', async (req, res, next) => {
  try {
    const { user } = currentAuth(req);
    const id = parseId(req.params.id);
    if (id == null) {
      res.status(400).json({ error: 'invalid id' });
      return;
    }
    const proposal = await ChatProposal.findOne({ where: { id } });
    if (!proposal) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const thread = await ChatThread.findOne({
      where: { id: proposal.threadId, userId: user.id },
    });
    if (!thread) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    if (proposal.status !== 'pending') {
      res.status(409).json({ error: 'not_pending', status: proposal.status });
      return;
    }
    proposal.set('status', 'rejected');
    await proposal.save();
    // Append role=tool message
    await ChatMessage.create({
      threadId: proposal.threadId,
      role: 'tool',
      contentText: JSON.stringify({ rejected: proposal.kind }),
      toolCalls: null,
      toolCallId: `proposal_${id}`,
      toolName: `reject_${proposal.kind}`,
      model: null,
      promptTokens: null,
      completionTokens: null,
      latencyMs: null,
      providerRequestId: null,
    });
    res.json({ status: 'rejected' });
  } catch (e) {
    next(e);
  }
});

export default router;
