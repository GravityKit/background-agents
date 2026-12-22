import type { SqlDatabase } from "./sql-database";

/**
 * The session's owner (`sessions.user_id`), or null for an ownerless or unknown session. Personal
 * provider accounts and personal MCP servers serve only sessions their owner owns.
 */
export async function sessionOwnerUserId(
  db: SqlDatabase,
  sessionId: string
): Promise<string | null> {
  const row = await db
    .prepare("SELECT user_id FROM sessions WHERE id = ?")
    .bind(sessionId)
    .first<{ user_id: string | null }>();
  return row?.user_id ?? null;
}
