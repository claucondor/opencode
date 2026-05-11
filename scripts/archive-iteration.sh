#!/bin/bash
# archive-iteration.sh — snapshot the current iteration's plan + stories + audit
# into .opencode/plans/archive/<version>/ so a new iteration can start fresh
# without losing the prior history.
#
# Invoked by the planner agent on detection of a completed-or-mid-flight
# prior iteration. Idempotent: refuses to overwrite an existing archive
# directory so a careless re-run cannot clobber history.
#
# Usage: archive-iteration.sh v1
#        archive-iteration.sh v2
#
# Run from the project root (containing .opencode/).
set -e

VERSION="${1:?usage: archive-iteration.sh v<N>   e.g. v1}"

PLANS_DIR=".opencode/plans"
REPORTS_DIR=".opencode/reports"
ARCHIVE_DIR="${PLANS_DIR}/archive/${VERSION}"

if [ ! -d "${PLANS_DIR}" ]; then
  echo "error: ${PLANS_DIR} does not exist — run from the project root" >&2
  exit 1
fi

if [ -d "${ARCHIVE_DIR}" ]; then
  echo "error: ${ARCHIVE_DIR} already exists — pick a different version or remove the existing archive first" >&2
  exit 1
fi

mkdir -p "${ARCHIVE_DIR}"

moved_count=0

if [ -f "${PLANS_DIR}/PLAN.md" ]; then
  mv "${PLANS_DIR}/PLAN.md" "${ARCHIVE_DIR}/PLAN.md"
  moved_count=$((moved_count + 1))
fi

if [ -d "${PLANS_DIR}/stories" ]; then
  mv "${PLANS_DIR}/stories" "${ARCHIVE_DIR}/stories"
  moved_count=$((moved_count + 1))
fi

if [ -f "${REPORTS_DIR}/audit-findings.md" ]; then
  # Copy not move — audit-findings.md is also referenced by current code;
  # keep the live copy so deploy can still cite it.
  cp "${REPORTS_DIR}/audit-findings.md" "${ARCHIVE_DIR}/audit-findings.md"
  moved_count=$((moved_count + 1))
fi

if [ "${moved_count}" -eq 0 ]; then
  rmdir "${ARCHIVE_DIR}"
  echo "warning: nothing to archive — no PLAN.md, no stories/, no audit-findings.md" >&2
  exit 0
fi

echo "archived to ${ARCHIVE_DIR} (${moved_count} item(s))"
echo "next: write ${ARCHIVE_DIR}/ITERATION_NOTES.md summarizing what was shipped/deferred"
