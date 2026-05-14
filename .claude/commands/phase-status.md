Show current phase status by reading CLAUDE.md.

1. Find the "Requirements checklist" section in CLAUDE.md
2. List each item with state:
   - [x] = done
   - [ ] = pending
3. Identify the next unticked item — that's the current sub-phase
4. Scan `src/` for files matching the expected layout for the current sub-phase
5. Output:
   - Completed items (count + names)
   - Pending items (count + names)
   - Current sub-phase
   - Files in src/ that support the current sub-phase
   - Anything in src/ that does NOT fit the layered structure in CLAUDE.md (red flag — report explicitly)