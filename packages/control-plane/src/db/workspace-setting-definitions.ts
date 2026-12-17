import { admissionRulesSchema, emptyAdmissionRules } from "@open-inspect/shared/admission-settings";
import { defineWorkspaceSetting } from "./workspace-settings-store";

/**
 * Every setting kept in `workspace_settings`. `(category, key)` is the table's primary key, so
 * listing them together keeps two features from claiming the same one.
 */
export const WORKSPACE_SETTING_CATEGORIES = {
  security: "security",
} as const;

/** Sign-in rules managed in the UI, added to the deployment's. None until an administrator saves some. */
export const ADMISSION_RULES_SETTING = defineWorkspaceSetting({
  category: WORKSPACE_SETTING_CATEGORIES.security,
  key: "admission_rules",
  schema: admissionRulesSchema,
  defaultValue: emptyAdmissionRules,
});
