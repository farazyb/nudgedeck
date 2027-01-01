# Releasing

1. Set the version in `package.json`, `package-lock.json` and `plugins/claude-code/.claude-plugin/plugin.json`, and write `docs/release-notes/<version>.md`. Merge that.
2. Push the tag `v<version>` on that commit. The release workflow runs the gate and the clean-install check, then creates the GitHub release with the package and `SHA256SUMS`.
3. Publish that same file to npm, with an account that may publish `nudgedeck`:

   ```sh
   npm publish https://github.com/farazyb/nudgedeck/releases/download/v<version>/nudgedeck-<version>.tgz
   ```

npm shows the publishing account's email address in the package's public details.
