import type { ReviewParams } from "./schema.ts";

/** Sample reviews used by `/review-demo`: realistic items so the tool can be tried without a real MR. */
import { type Scope, SCOPES } from "./actions.ts";

type DemoItem = ReviewParams["findings"][number];

const FINDINGS: DemoItem[] = [
  {
    id: "F1",
    severity: "high",
    lane: "yellow",
    zone: "documents",
    file: "apps/api/src/kyc/upload.ts",
    startLine: 46,
    endLine: 48,
    sections: [
      {
        title: "Overview",
        body: "**Ce qui change** : le nom du fichier est nettoyé avant d'aller au stockage.\n\n```text\nuploadKyc (upload.ts:46)\n  sanitizeFileName(file.name)\n  storage.put(safeName)\n  auditLog.write(file.name)   ← nom brut\n```",
      },
      {
        title: "Risk",
        tone: "risk",
        body: "le journal d'audit reçoit encore le nom non nettoyé.",
      },
      {
        title: "Why",
        body: "The upload name comes straight from the client. `sanitizeFileName()` only runs on the storage path: the audit log and the S3 object metadata still receive the raw name, so a crafted name can still inject path separators or control characters there.",
      },
      {
        title: "Impact",
        body: "A crafted file name can forge or corrupt audit log lines for KYC documents.",
        tone: "risk",
      },
      {
        title: "Fix",
        body: "Sanitise once at the top of the handler and pass `safeName` to storage, logger and metadata.",
        tone: "fix",
      },
    ],
    plannedComment:
      "The original file name still reaches the audit log and the object metadata. Please sanitise it once at the top of the handler and use `safeName` everywhere.",
  },
  {
    id: "F2",
    severity: "critical",
    lane: "red",
    zone: "auth",
    file: "apps/api/src/auth/session.ts",
    startLine: 88,
    endLine: 91,
    sections: [
      {
        title: "Overview",
        body: "**Ce qui change** : une session expirée est maintenant acceptée.\n\n```diff\n-  if (payload.exp < now) return null\n+  if (payload.exp < now) return payload\n```",
      },
      {
        title: "Risk",
        tone: "risk",
        body: "toute session expirée passe l'authentification.",
      },
      {
        title: "Why",
        body: "The rewritten branch returns the payload when the token IS expired, so every expired session is accepted. The optional-`exp` intent is right, the return value is inverted.",
      },
      {
        title: "Impact",
        body: "Anyone holding an old token stays logged in forever.",
        tone: "risk",
      },
      {
        title: "Fix",
        body: "Return `null` when `exp` is present and in the past; only skip the check when `exp` is absent.",
        tone: "fix",
      },
    ],
    plannedComment:
      "This returns `payload` for an expired token, so expired sessions are accepted. It should return `null` there.",
  },
  {
    id: "F3",
    severity: "medium",
    lane: "green",
    file: "apps/web/src/components/UploadForm.tsx",
    startLine: 23,
    endLine: 27,
    sections: [
      {
        title: "Overview",
        body: "**Ce qui change** : l'erreur d'upload est avalée et remplacée par un message générique.\n\n```text\nUploadForm.onSubmit (UploadForm.tsx:23)\n  uploadKyc(file)\n    catch → setError('Upload failed')\n```",
      },
      {
        title: "Risk",
        tone: "risk",
        body: "un fichier trop gros (413) et une panne réseau s'affichent pareil.",
      },
      {
        title: "Why",
        body: "The catch swallows the error: the user sees a generic message and nothing is reported, so a 413 (file too large) and a network failure look identical.",
      },
      {
        title: "Impact",
        body: "Users retry a file that can never pass, and support cannot tell the two cases apart.",
        tone: "risk",
      },
      {
        title: "Fix",
        body: "Show the API error (413 vs network) and report it instead of a generic message.",
        tone: "fix",
      },
    ],
    plannedComment:
      "The catch hides why the upload failed. Show the API error (413 vs network) and report it, instead of a generic message.",
  },
  {
    id: "F4",
    severity: "low",
    // Low severity, but a sensitive zone: still lands in "To decide" and is never bulk-ignored.
    zone: "kyc",
    file: "apps/api/src/kyc/upload.test.ts",
    startLine: 12,
    endLine: 12,
    sections: [
      {
        title: "Overview",
        body: "**Ce qui change** : le test compare la valeur de config avec elle-même.\n\n```diff\n-  expect(limit).toBe(10485760)\n+  expect(limit).toBe(config.kycUploadLimitBytes)\n```",
      },
      {
        title: "Risk",
        tone: "risk",
        body: "le test ne peut plus jamais échouer.",
      },
      { title: "Why", body: "The assertion now compares the config value with itself, so it can never fail." },
      { title: "Impact", body: "A wrong limit in the config would go unnoticed by the test suite.", tone: "risk" },
      { title: "Fix", body: "Compare with a literal: `expect(limit).toBe(10 * 1024 * 1024)`.", tone: "fix" },
    ],
    plannedComment: "This asserts the config against itself. Compare with a literal so the test can fail.",
  },
  {
    id: "F5",
    severity: "info",
    file: "docs/kyc.md",
    startLine: 31,
    endLine: 31,
    sections: [
      {
        title: "Overview",
        body: "**Ce qui change** : la doc cite la variable `KYC_UPLOAD_LIMIT_BYTES`.\n\n```diff\n-Uploads are limited to 10 MB.\n+Uploads are limited to 10 MB (default, see `KYC_UPLOAD_LIMIT_BYTES`).\n```",
      },
      {
        title: "Risk",
        tone: "risk",
        body: "aucun.",
      },
      { title: "Why", body: "Docs updated correctly; the env var name matches `config.ts`." },
      { title: "Impact", body: "None, nothing to change.", tone: "info" },
      { title: "Fix", body: "No fix needed.", tone: "fix" },
    ],
    plannedComment: "Docs look good: the env var name matches config.ts.",
  },
  {
    id: "F6",
    severity: "low",
    file: "apps/web/src/components/UploadForm.tsx",
    startLine: 8,
    endLine: 8,
    sections: [
      {
        title: "Overview",
        body: "**Ce qui change** : un import inutilisé reste dans le composant.\n\n```diff\n-import { useState } from 'react'\n+import { useState, useMemo } from 'react'\n```",
      },
      {
        title: "Risk",
        tone: "risk",
        body: "aucun, juste du bruit dans le bundle.",
      },
      { title: "Why", body: "`useMemo` is imported but never used; the linter would flag it." },
      { title: "Impact", body: "None at runtime.", tone: "info" },
      { title: "Fix", body: "Drop the unused import.", tone: "fix" },
    ],
    plannedComment: "`useMemo` is imported but unused, please drop it.",
  },
];

const CHANGES: DemoItem[] = [
  {
    id: "C1",
    kind: "change",
    severity: "high",
    zone: "documents",
    lane: "red",
    file: "db/migrations/0042_drop_legacy_doc_url.sql",
    startLine: 1,
    endLine: 3,
    sections: [
      {
        title: "Overview",
        body: "**Ce qui change** : la colonne `documents.legacy_url` est supprimée de la base.\n\n```diff\n+ALTER TABLE documents DROP COLUMN legacy_url;\n+DROP INDEX IF EXISTS documents_legacy_url_idx;\n```",
      },
      {
        title: "Risk",
        tone: "risk",
        body: "irréversible si le backfill 0038 a laissé des lignes sans nouvelle adresse.",
      },
      {
        title: "What to check",
        body: "- The 0038 backfill of `documents.storage_key` is complete in production.\n- `SELECT count(*) FROM documents WHERE storage_key IS NULL` returns 0.",
      },
      {
        title: "Blast radius",
        body: "Every document whose `storage_key` is NULL loses its only pointer, with no rollback. Splitting the release (stop reading `legacy_url` first, drop the column one release later) removes the risk.",
        tone: "risk",
      },
    ],
    plannedComment:
      "Is the 0038 backfill of documents.storage_key complete in production? This drops legacy_url with no rollback. Could the DROP go in a follow-up release once we've checked that no row has a NULL storage_key?",
  },
  {
    id: "C2",
    kind: "change",
    severity: "medium",
    file: "apps/api/src/kyc/retry.ts",
    startLine: 12,
    endLine: 19,
    sections: [
      {
        title: "Overview",
        body: "**Ce qui change** : le retry passe de 3 essais à un budget de temps.\n\n```diff\n-  const maxAttempts = 3;\n+  const deadline = Date.now() + config.kycRetryBudgetMs;\n+  throw new RetryBudgetExceeded();\n```",
      },
      {
        title: "Risk",
        tone: "risk",
        body: "les appelants qui testent l'ancien type d'erreur ne le reconnaissent plus.",
      },
      {
        title: "What to check",
        body: "- The default of `kycRetryBudgetMs` against the request timeout.\n- Callers that match on the original error type.",
      },
      {
        title: "Blast radius",
        body: "A slow provider can hold an upload request open for the whole budget, and `catch` blocks that expect the last error now see `RetryBudgetExceeded`.",
        tone: "risk",
      },
    ],
    plannedComment:
      "The retry now runs for a time budget instead of 3 attempts and throws a different error. What is the default of kycRetryBudgetMs, and do callers still handle the original error type?",
  },
];

const withoutDraft = (item: DemoItem): DemoItem => {
  const { plannedComment: _drop, ...rest } = item;
  return rest;
};

/** Demo review for a scope: findings and risky changes, with that scope's wording. */
export function demoReview(scope: Scope): ReviewParams {
  const local = scope === "local";
  return {
    title: local
      ? "Local review: feat/kyc-upload-limit (3 commits ahead of main)"
      : "MR !482 KYC upload: size limit from config",
    context: `demo data · ${local ? "own branch, no MR" : "branch feat/kyc-upload-limit · head e41d07c"} · 6 findings + 2 risky changes`,
    scope,
    findings: [
      ...(local ? FINDINGS.map((finding, index) => (index === 0 ? finding : withoutDraft(finding))) : FINDINGS),
      ...CHANGES,
    ],
  };
}

/** Prompt for `/review-demo agent`: makes the agent call the tool once with the sample items, then report the result. */
export function demoPrompt(scope: Scope = "mr"): string {
  return [
    "This is a demo of the `review_findings` tool, no real merge request is involved.",
    "Call `review_findings` exactly once with exactly this JSON as arguments (do not change it):",
    "",
    "```json",
    JSON.stringify(demoReview(scope), null, 2),
    "```",
    "",
    "When the tool returns, summarise in two or three lines what the Owner chose for each item and which texts they typed. Do not post or change anything.",
  ].join("\n");
}

export type DemoCommand =
  | { mode: "agent"; scope: Scope }
  | { mode: "ui"; scope: Scope }
  | { mode: "invalid"; message: string };

export const DEMO_USAGE =
  "/review-demo agent [local|mr]  (asks the model)  ·  /review-demo ui [local|mr]  (opens the UI, no model call)";

const isScope = (word: string): word is Scope => (SCOPES as readonly string[]).includes(word);

/** `/review-demo` arguments: no words or `agent` (optionally with a scope) calls the model; a scope alone (or `ui`) opens the UI directly. */
export function parseDemoArgs(args: string): DemoCommand {
  const words = args
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word !== "");
  let scope: Scope = "mr";
  let agent = words.length === 0;
  for (const word of words) {
    if (word === "agent") {
      agent = true;
    } else if (isScope(word)) {
      scope = word;
    } else if (word !== "ui") {
      return { mode: "invalid", message: `Unknown argument "${word}". Usage: ${DEMO_USAGE}` };
    }
  }
  return agent ? { mode: "agent", scope } : { mode: "ui", scope };
}
