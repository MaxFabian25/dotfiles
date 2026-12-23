# Pulls trust what GitHub holds on main

A pull installs the tested commit on `main`, a merged pull request included, and checks no commit signature. Whoever can write to either repository on GitHub can therefore change what every device installs. The owner chose this on 15 November 2026, so that changes can land through GitHub's merge button.

## Considered options

- **An SSH signature pinned on each device:** rejected, because a commit that GitHub's merge button makes would not carry it.
