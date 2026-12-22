import type {
  ModelProviderAccount,
  ProviderAccountVisibility,
} from "@open-inspect/shared/types/provider-accounts";

/** The owner column to write for a visibility: personal rows always name one, shared rows none. */
export function providerAccountOwnership(
  visibility: ProviderAccountVisibility | undefined,
  ownerUserId: string | null | undefined
): { visibility: ProviderAccountVisibility; ownerUserId: string | null } {
  if (visibility !== "personal") return { visibility: "shared", ownerUserId: null };
  if (!ownerUserId) throw new Error("A personal provider account requires an owner");
  return { visibility: "personal", ownerUserId };
}

/** Whether a user may select or manage-as-owner this account: shared, or personal and theirs. */
export function isProviderAccountUsableBy(
  account: Pick<ModelProviderAccount, "visibility" | "ownerUserId">,
  userId: string | null | undefined
): boolean {
  if ((account.visibility ?? "shared") === "shared") return true;
  return Boolean(userId) && account.ownerUserId === userId;
}
