/**
 * Persistent Local Conversation History & Administrator Feedback Store (SQLite)
 *
 * - Conversations are strictly scoped to the signed-in userId.
 * - Unverified AI outputs NEVER automatically become trusted learning rules.
 * - Administrators can mark responses helpful (+1) or flag/correct (-1) with notes.
 */

import crypto from 'node:crypto';
import { db } from '../db.ts';
import type {
  AiAssistantResponsePayload,
  AiConversationRecord,
  AiStoredMessage,
} from './types.ts';

export function listUserConversations(userId: string, limit = 40): AiConversationRecord[] {
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 40));
  const rows = db
    .prepare(
      `SELECT c.id, c.user_id, c.title, c.created_at, c.updated_at,
              (SELECT COUNT(*) FROM ai_messages m WHERE m.conversation_id = c.id) AS msg_count
       FROM ai_conversations c
       WHERE c.user_id = ?
       ORDER BY c.updated_at DESC
       LIMIT ?`,
    )
    .all(userId, safeLimit) as unknown as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    id: String(r.id || ''),
    userId: String(r.user_id || ''),
    title: String(r.title || 'New Conversation'),
    messageCount: Number(r.msg_count || 0),
    createdAt: String(r.created_at || ''),
    updatedAt: String(r.updated_at || ''),
  }));
}

export function createConversation(userId: string, title?: string): AiConversationRecord {
  const id = `conv_${crypto.randomBytes(6).toString('hex')}`;
  const now = new Date().toISOString();
  const cleanTitle = String(title || 'New Conversation').trim().slice(0, 110) || 'New Conversation';

  db.prepare(
    `INSERT INTO ai_conversations (id, user_id, title, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(id, userId, cleanTitle, now, now);

  return {
    id,
    userId,
    title: cleanTitle,
    messageCount: 0,
    createdAt: now,
    updatedAt: now,
  };
}

export function getOwnedConversation(
  conversationId: string,
  userId: string,
): AiConversationRecord | null {
  const row = db
    .prepare(
      `SELECT c.id, c.user_id, c.title, c.created_at, c.updated_at,
              (SELECT COUNT(*) FROM ai_messages m WHERE m.conversation_id = c.id) AS msg_count
       FROM ai_conversations c
       WHERE c.id = ? AND c.user_id = ?
       LIMIT 1`,
    )
    .get(conversationId, userId) as unknown as Record<string, unknown> | undefined;

  if (!row) return null;
  return {
    id: String(row.id || ''),
    userId: String(row.user_id || ''),
    title: String(row.title || 'New Conversation'),
    messageCount: Number(row.msg_count || 0),
    createdAt: String(row.created_at || ''),
    updatedAt: String(row.updated_at || ''),
  };
}

export function deleteOwnedConversation(conversationId: string, userId: string): boolean {
  const info = db
    .prepare('DELETE FROM ai_conversations WHERE id = ? AND user_id = ?')
    .run(conversationId, userId);
  return Number(info.changes) > 0;
}

export function getConversationMessages(
  conversationId: string,
  limit = 60,
): AiStoredMessage[] {
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 60));
  const rows = db
    .prepare(
      `SELECT id, conversation_id, role, content, intent, tools_used_json, response_payload_json,
              feedback_rating, feedback_note, created_at
       FROM ai_messages
       WHERE conversation_id = ?
       ORDER BY created_at ASC
       LIMIT ?`,
    )
    .all(conversationId, safeLimit) as unknown as Array<Record<string, unknown>>;

  return rows.map((r) => {
    let toolsUsed: string[] = [];
    let payload: AiAssistantResponsePayload | null = null;
    try {
      const parsedTools = JSON.parse(String(r.tools_used_json || '[]'));
      if (Array.isArray(parsedTools)) toolsUsed = parsedTools.map((t) => String(t));
    } catch {
      toolsUsed = [];
    }
    try {
      const rawPayload = String(r.response_payload_json || '{}');
      if (rawPayload && rawPayload !== '{}') {
        payload = JSON.parse(rawPayload) as AiAssistantResponsePayload;
      }
    } catch {
      payload = null;
    }

    return {
      id: String(r.id || ''),
      conversationId: String(r.conversation_id || ''),
      role: r.role === 'assistant' ? 'assistant' : 'user',
      content: String(r.content || ''),
      intent: String(r.intent || ''),
      toolsUsed,
      payload,
      feedbackRating: Number(r.feedback_rating || 0),
      feedbackNote: String(r.feedback_note || ''),
      createdAt: String(r.created_at || ''),
    };
  });
}

/**
 * Fetches ONLY the most recent `limit` messages (default 8) in chronological order,
 * avoiding full-thread scans and large historical JSON payload deserialization.
 */
export function getRecentConversationMessages(
  conversationId: string,
  limit = 8,
): AiStoredMessage[] {
  const safeLimit = Math.max(1, Math.min(40, Number(limit) || 8));
  const rows = db
    .prepare(
      `SELECT id, conversation_id, role, content, intent, tools_used_json, response_payload_json,
              feedback_rating, feedback_note, created_at
       FROM ai_messages
       WHERE conversation_id = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT ?`,
    )
    .all(conversationId, safeLimit) as unknown as Array<Record<string, unknown>>;

  return rows.reverse().map((r) => {
    let toolsUsed: string[] = [];
    let payload: AiAssistantResponsePayload | null = null;
    try {
      const parsedTools = JSON.parse(String(r.tools_used_json || '[]'));
      if (Array.isArray(parsedTools)) toolsUsed = parsedTools.map((t) => String(t));
    } catch {
      toolsUsed = [];
    }
    // Only parse assistant payload (needed for contextState) — skip empty '{}'
    const rawPayload = String(r.response_payload_json || '{}');
    if (r.role === 'assistant' && rawPayload.length > 2) {
      try {
        payload = JSON.parse(rawPayload) as AiAssistantResponsePayload;
      } catch {
        payload = null;
      }
    }

    return {
      id: String(r.id || ''),
      conversationId: String(r.conversation_id || ''),
      role: r.role === 'assistant' ? 'assistant' : 'user',
      content: String(r.content || ''),
      intent: String(r.intent || ''),
      toolsUsed,
      payload,
      feedbackRating: Number(r.feedback_rating || 0),
      feedbackNote: String(r.feedback_note || ''),
      createdAt: String(r.created_at || ''),
    };
  });
}

export function appendConversationMessage(input: {
  conversationId: string;
  role: 'user' | 'assistant';
  content: string;
  intent?: string;
  toolsUsed?: string[];
  payload?: AiAssistantResponsePayload | null;
  updateTitleIfFirst?: boolean;
}): AiStoredMessage {
  const id = `msg_${crypto.randomBytes(6).toString('hex')}`;
  const now = new Date().toISOString();
  const content = String(input.content || '').slice(0, 12_000);
  const intent = String(input.intent || '').slice(0, 60);
  const toolsUsed = input.toolsUsed || [];

  // Keep persisted payload compact (store up to 150 preview student rows in history)
  let storedPayload: AiAssistantResponsePayload | null = input.payload || null;
  if (storedPayload && Array.isArray(storedPayload.students) && storedPayload.students.length > 150) {
    storedPayload = {
      ...storedPayload,
      students: storedPayload.students.slice(0, 150),
    };
  }

  db.prepare(
    `INSERT INTO ai_messages (
      id, conversation_id, role, content, intent, tools_used_json, response_payload_json, feedback_rating, feedback_note, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, '', ?)`,
  ).run(
    id,
    input.conversationId,
    input.role,
    content,
    intent,
    JSON.stringify(toolsUsed),
    storedPayload ? JSON.stringify(storedPayload) : '{}',
    now,
  );

  if (input.updateTitleIfFirst && input.role === 'user') {
    const newTitle = content.replace(/\s+/g, ' ').trim().slice(0, 72) || 'Conversation';
    db.prepare(
      `UPDATE ai_conversations
       SET title = CASE WHEN title = 'New Conversation' THEN ? ELSE title END,
           updated_at = ?
       WHERE id = ?`,
    ).run(newTitle, now, input.conversationId);
  } else {
    db.prepare('UPDATE ai_conversations SET updated_at = ? WHERE id = ?').run(
      now,
      input.conversationId,
    );
  }

  return {
    id,
    conversationId: input.conversationId,
    role: input.role,
    content,
    intent,
    toolsUsed,
    payload: storedPayload,
    feedbackRating: 0,
    feedbackNote: '',
    createdAt: now,
  };
}

export function recordMessageFeedback(options: {
  messageId: string;
  userId: string;
  rating: -1 | 0 | 1;
  note?: string;
}): { ok: boolean; userPrompt?: string; appliedFilters?: Record<string, unknown> } {
  const row = db
    .prepare(
      `SELECT m.id, m.conversation_id, m.response_payload_json, c.user_id
       FROM ai_messages m
       JOIN ai_conversations c ON c.id = m.conversation_id
       WHERE m.id = ? AND c.user_id = ?
       LIMIT 1`,
    )
    .get(options.messageId, options.userId) as unknown as Record<string, unknown> | undefined;

  if (!row) return { ok: false };

  const note = String(options.note || '').trim().slice(0, 300);
  db.prepare(
    'UPDATE ai_messages SET feedback_rating = ?, feedback_note = ? WHERE id = ?',
  ).run(options.rating, note, options.messageId);

  // Also locate the immediately preceding user message for optional admin-approved teaching
  const prevUser = db
    .prepare(
      `SELECT content FROM ai_messages
       WHERE conversation_id = ? AND role = 'user' AND created_at <= (SELECT created_at FROM ai_messages WHERE id = ?)
       ORDER BY created_at DESC
       LIMIT 1`,
    )
    .get(String(row.conversation_id), options.messageId) as unknown as { content?: string } | undefined;

  let appliedFilters: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(String(row.response_payload_json || '{}')) as {
      appliedFilters?: Record<string, unknown>;
    };
    if (parsed.appliedFilters && typeof parsed.appliedFilters === 'object') {
      appliedFilters = parsed.appliedFilters;
    }
  } catch {
    appliedFilters = undefined;
  }

  return {
    ok: true,
    userPrompt: prevUser?.content ? String(prevUser.content) : undefined,
    appliedFilters,
  };
}
