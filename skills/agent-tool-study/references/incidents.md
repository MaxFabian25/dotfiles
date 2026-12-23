# Incidents behind this skill's rules

A dated record of what happened before a rule in `SKILL.md` was written. Read this before you propose changing or dropping one of those rules.

| Rule | What happened |
| --- | --- |
| Step 3: every run folder lies outside the real home folder | In one published study a setup with a scratch `HOME` still loaded the user's `~/.claude/CLAUDE.md` as project instructions, because its run folder sat under the real home. |
| Step 4: the study's folder is a local Git repository with no remote, committed after each counted run | On 18 November 2026 a fix round ran a study's site build as a baseline, and the build rewrote the study's stored counts file with a live recount. The agent found the change by comparing the file with a copy of the whole study folder it had made before the build, and restored it from that copy. |
| Step 6: a fresh reviewer answers four questions before the user sees a post, thread or reply as ready | In November 2026 the user sent a finished thread back on each of the four questions. |
