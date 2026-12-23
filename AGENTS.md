# Cover Call release instructions

## Production deployment

- The production Portainer deployment pulls `ghcr.io/lachlanmcculloch/cover-call`, typically using `latest` or a digest-pinned reference. A standalone Docker archive or GitHub Release attachment is insufficient for this deployment to receive an update.
- Production runs on Intel/AMD x86-64. Build the release image for `linux/amd64`, even when developing on an Apple Silicon Mac.
- Keep the existing persistent `/data` volume during upgrades. Preserve queue history, saved BookOrbit configuration, accounts and encrypted connection credentials.

## Versioning and publishing

- Before choosing a new version, inspect **GHCR tags and image metadata**, GitHub release tags, and the deployed image reference. Local Git history, local image tags and GitHub Releases alone may omit versions already published to GHCR.
- Fetch the current remote branches before starting release work. Verify the deployed image's `org.opencontainers.image.revision` label against the fetched source, and build from the up-to-date production code so existing features are retained. Do not assume a provided worktree or its local `main` is current.
- The registry already had tags through `1.2.1` on 2026-12-23, including `1.1.0` and `1.2.0`. This is historical context, not the current latest version; query GHCR every time.
- Choose a version newer than the existing published deployment. Never reuse an existing version tag for different contents. Keep the application package version, Git tag, release title, deployment examples and container image tags aligned.
- Publish the verified `linux/amd64` image to `ghcr.io/lachlanmcculloch/cover-call:<version>` and update `latest` to that same release once it is ready. Retain existing release images and digests for rollback.
- Verify the published GHCR manifest, including its actual digest and `linux/amd64` platform. Include the exact registry reference and new digest in the release confirmation. A digest-pinned Portainer stack needs its digest updated explicitly.
- GitHub Release archives and SHA-256 checksums are additional distribution assets. Publishing those assets does not by itself publish an image to GHCR.
- The `Publish Intel container` workflow runs on a pushed `vX.Y.Z` tag. Push the source and version tag, wait for the workflow to succeed, and verify the registry before creating the GitHub Release. Use the established registry authentication or repository workflow with package-write permissions. If GHCR publishing is blocked, report that specific blocker rather than describing the registry image as published.
