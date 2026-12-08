# Authoritative Specifications & Document Hierarchy

## Authority Hierarchy

All architecture, design, and engineering implementation in Creative Work OS follows the strict precedence chain:

1. **Product Specification (Authority Level 1):**
   `../Creative-Work-OS-Product-Spec-2026-11-17-v5(1).md` (Reconciled 17 November 2026, Revision 5)
2. **UX Specification (Authority Level 2):**
   `../Creative-Work-OS-UX-Spec-2026-11-17-v5(1).md` (Reconciled 17 November 2026, Revision 5)
3. **Master Technical / Build Specification (Authority Level 3):**
   `../Creative-Work-OS-Master-Technical-Build-Spec-2026-11-17-Draft-v4-Electron(1).md` (Draft v4 — Electron selected, 17 November 2026)

## Non-Mutation & Source Filename Note

- All three authoritative specification files remain unmodified in `docs/`.
- Note on file naming: the Phase 00 request and Draft v4 Technical Specification frontmatter cite `...(2).md` filenames (`Creative-Work-OS-Product-Spec-2026-11-17-v5(2).md`, `Creative-Work-OS-UX-Spec-2026-11-17-v5(2).md`, `Creative-Work-OS-Master-Technical-Build-Spec-2026-11-17-Draft-v4-Electron(2).md`). On disk in `docs/`, the canonical source files are named with `(1).md`. Engineering traceability links directly to the actual `(1).md` files on disk without renaming or mutating them.
- **PROD-BILL-50 Source Reconciliation Pending:** As recorded in Technical Spec §32, self-service pricing covers 21–50 active Members and Contact us begins at 51+. Authoritative Product Spec §3A.4 has not yet been edited to remove the original wording overlap and remains explicitly flagged in the [Decision Register](../decisions/decision-register.md).
