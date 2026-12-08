# Contributing to repo-dataset

Thank you for contributing to `@mcptoolshop/repo-dataset`!

## Development Setup

1. Clone the repository and install dependencies using the committed lockfile (Node >= 20 required; Node 22+ recommended for CI parity):

   ```bash
   npm ci
   ```

2. Run the verification suite (TypeScript strict typecheck, build, unit tests, and `fast-check` property-based fuzz tests):

   ```bash
   npm run typecheck
   npm run build
   npm test
   ```

   Or run the combined verification gate:

   ```bash
   npm run verify
   ```

3. Verify dependencies and repository structure boundaries:

   ```bash
   npm audit --audit-level=high
   npm audit --audit-level=high --prefix site
   npx --yes @dogfood-lab/atlas@1.28.0 check
   ```

## Pull Request Guidelines

- Keep changes focused and ensure `npm run typecheck` and `npm run verify` pass with zero TypeScript errors and zero failing or skipped tests.
- Add or update unit and property-based fuzz tests under `src/tests/` for any new or modified parser, scanner, validator, or formatter behavior.
- Ensure path-traversal, symlink, and prototype-pollution guards are preserved when handling untrusted repository inputs.
- If you add, remove, or reorganize modules across repository boundaries, update `atlas/` via `npx --yes @dogfood-lab/atlas@1.28.0 map`.
- Never commit secrets, tokens, credentials, local machine paths, or personal information.
- Do not open security vulnerability reports as public issues; see [SECURITY.md](SECURITY.md) for private reporting.
