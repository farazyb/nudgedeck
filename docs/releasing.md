# Releasing

1. Set the version in `package.json`, `package-lock.json`, `plugins/claude-code/.claude-plugin/plugin.json` and the install commands in `README.md`, and write `docs/release-notes/<version>.md`. Merge that.
2. Push the tag `v<version>` on that commit. The release workflow runs the gate and the clean-install check, then creates the GitHub release with the package and `SHA256SUMS`.

`nudgedeck update` finds the newest release through GitHub's "latest release", so do not mark a release as latest before its files are on it.

NudgeDeck is not published to npm. Publishing it there would show the publishing account's email address in the package's public details, and the README warns that a package of this name there is not from this project.
