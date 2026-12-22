import type { SqlDatabase } from "../db/sql-database";
import {
  ModelProviderAccountStore,
  type ModelProviderAccount,
} from "../db/model-provider-accounts";
import { isProviderAccountUsableBy } from "./account-visibility";
import type { SessionModelProviderAuthInput } from "./provider-auth-contracts";

/**
 * The first provider-account binding in `bindings` that `userId` may not use: a personal account
 * owned by someone else. Null when every binding is usable. Used where a binding is copied rather
 * than resolved, such as a child session inheriting its parent's bindings.
 */
export async function firstUnusablePersonalBinding(
  db: SqlDatabase,
  bindings: readonly SessionModelProviderAuthInput[],
  userId: string | null
): Promise<SessionModelProviderAuthInput | null> {
  const accounts = new ModelProviderAccountStore(db);
  for (const binding of bindings) {
    if (binding.authMode !== "provider_account" || !binding.providerAccountId) continue;
    const account = await accounts.getById(binding.providerAccountId);
    if (account && !isProviderAccountUsableBy(account, userId)) return binding;
  }
  return null;
}

/** The session's owner (`sessions.user_id`), or null for an ownerless or unknown session. */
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

/**
 * Whether a session may draw credentials from `account`. A personal account serves only sessions
 * its owner owns; collaborators prompting that session run on the owner's account, since the
 * session runs for its owner.
 */
export async function sessionMayUseAccount(
  db: SqlDatabase,
  sessionId: string,
  account: Pick<ModelProviderAccount, "visibility" | "ownerUserId">
): Promise<boolean> {
  if ((account.visibility ?? "shared") === "shared") return true;
  return isProviderAccountUsableBy(account, await sessionOwnerUserId(db, sessionId));
}
