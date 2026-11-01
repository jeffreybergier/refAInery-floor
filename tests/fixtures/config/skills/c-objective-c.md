---
name: C and Objective-C Programming
description: Write portable C and legacy-compatible Cocoa code with explicit ownership.
---

- Follow project rules first. Consult “Objective-C conventions” and “Use the
  shared libraries” in `/altivec/templates/AGENTS.md`; do not reread unrelated
  setup sections.
- Keep non-UI logic in portable C without Apple-framework imports. Use the
  project's designated Objective-C bridges; keep raw C/database APIs out of UI.
- Preserve compiler and runtime floors. Tiger-shared code uses MRC, explicit
  ivars/accessors, and bracket syntax; no required ARC, properties, blocks, or
  GCD. Use ARC only in source groups already configured for it.
- Make ownership explicit: free C allocations, balance retains/releases, copy
  stored strings, and invalidate callbacks before releasing their targets.
  Publish UI changes on the main thread; keep queries and caches bounded.
- Check SDK declarations and runtime availability separately. Reuse project
  compatibility helpers rather than scattering checks or suppressing warnings.
- Reuse Altivec libraries. Read only the relevant contract under `/altivec`:
  `docs/{keychain,notifications,sqlite}.md` or `libs/cocoa/COLLECTIONS.md`.
- Run affected tests/builds; use sanitizers or static analysis for ownership and
  parsing changes. Report new warnings and untested native behavior.
