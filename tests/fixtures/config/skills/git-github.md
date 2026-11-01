---
name: Git, gh, and GitHub Usage
description: Inspect repositories, make focused commits, and handle authorized GitHub work.
---

- Check `git status`, branch, remotes, and diff before changing anything.
  Preserve unrelated work and pinned submodules. Never reset, clean, force-push,
  or rewrite history without explicit authorization.
- Follow project commit rules. Otherwise, after relevant checks pass, commit
  only this task's files using a short Conventional Commit (`feat:`, `fix:`,
  `docs:`, etc.). Honor requests to leave changes uncommitted. Review
  `git diff --cached` first. Use per-commit identity, not global configuration:
  `git -c user.name=Strappy -c user.email=strappy@jeffburg.com commit -m 'type: description'`.
- Keep credentials, SDK archives, generated output, and diagnostic logs out of
  Git. Never print tokens or embed them in remote URLs.
- Use `gh --help` or `gh <command> --help` for syntax. Confirm the repository
  and issue/PR number; inspect with `gh issue view`, `gh pr view`,
  `gh pr diff`, and `gh pr checks` before acting.
- Pushes, comments, PR creation/merges, and releases require user authorization.
  For Altivec releases, consult `/altivec/packages/altivec-release/README.md`;
  preparation is not publication.
