/**
 * A stored thread as the messages the model is sent.
 *
 * The API refuses a history in which a tool result does not directly follow the
 * assistant message that made the call, or in which a call has no result. The
 * stored rows can break both rules: the window may start in the middle of a
 * turn, a turn may have died halfway, and Apply and Reject add a row of their
 * own whenever the user clicks. One bad row would block the thread for good, so
 * the rows are sorted out here, each time they are read.
 */
import type { Transaction } from 'sequelize';
import { ChatMessage, type ChatProposal } from '../../models';
import type { ChatMessageForApi } from './openaiClient';

const OUTCOME_ID_PREFIX = 'proposal_';

/**
 * Record what the user did with a proposal. The thread shows it as a tool row,
 * but no model call asked for it: see `outcomeForModel`.
 */
export async function recordOutcome(
  proposal: ChatProposal,
  action: 'apply' | 'reject',
  content: Record<string, unknown>,
  transaction?: Transaction,
): Promise<void> {
  await ChatMessage.create(
    {
      threadId: proposal.threadId,
      role: 'tool',
      contentText: JSON.stringify(content),
      toolCalls: null,
      toolCallId: `${OUTCOME_ID_PREFIX}${proposal.id}`,
      toolName: `${action}_${proposal.kind}`,
      model: null,
      promptTokens: null,
      completionTokens: null,
      latencyMs: null,
      providerRequestId: null,
    },
    { transaction },
  );
}

/** The last `limit` messages of a thread, oldest first. */
export async function loadHistory(threadId: number, limit: number): Promise<ChatMessageForApi[]> {
  const rows = await ChatMessage.findAll({
    where: { threadId },
    order: [['id', 'DESC']],
    limit,
  });
  return toApiMessages(rows.reverse());
}

function toApiMessages(rows: ChatMessage[]): ChatMessageForApi[] {
  const out: ChatMessageForApi[] = [];
  const answered = new Set<ChatMessage>();
  rows.forEach((row, index) => {
    if (row.role === 'user') {
      out.push({ role: 'user', content: row.contentText ?? '' });
    } else if (row.role === 'assistant') {
      const results = new Map<string, ChatMessage>();
      for (const { id } of row.toolCalls ?? []) {
        const result = rows
          .slice(index + 1)
          .find((r) => r.role === 'tool' && r.toolCallId === id && !answered.has(r));
        if (!result) continue;
        answered.add(result);
        results.set(id, result);
      }
      const calls = (row.toolCalls ?? []).filter((c) => results.has(c.id));
      if (!row.contentText && calls.length === 0) return;
      out.push({
        role: 'assistant',
        content: row.contentText,
        ...(calls.length > 0 ? { tool_calls: calls } : {}),
      });
      for (const { id } of calls) {
        out.push({ role: 'tool', content: results.get(id)?.contentText ?? '', tool_call_id: id });
      }
    } else if (row.toolCallId?.startsWith(OUTCOME_ID_PREFIX)) {
      out.push({ role: 'user', content: outcomeForModel(row) });
    }
    // Any other tool row went out with its call, or lost it to the window.
  });
  return out;
}

/** The click was the user's, so the user reports it. */
function outcomeForModel(row: ChatMessage): string {
  const id = (row.toolCallId as string).slice(OUTCOME_ID_PREFIX.length);
  const did = row.toolName?.startsWith('reject_') ? 'rejected' : 'applied';
  return `[The user ${did} proposal ${id}: ${row.contentText ?? ''}]`;
}
