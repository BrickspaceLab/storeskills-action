# Comprehensive Shopify Audit for GitHub Actions

Audit a Shopify storefront from a private GitHub repository. Store Skills loads the active Comprehensive Check catalog from Glue. Claude Code reviews storefront and theme evidence on your runner. The job summary counts passing, failing, blocked and inapplicable Checks. Download `report.json` and `provenance.json` from the **comprehensive-shopify-audit** artifact. An incomplete or invalid report fails the run. A valid report can contain actionable Issues.

## Set up a Claude subscription audit

1. Sign in with a Store Skills account with an available audit and run `npx glue-fast init-ci brickspacelab/storeskills --site https://glue.fast` in a private repository. Use a release that declares the `comprehensive-shopify-audit` task. Follow the CLI instructions to configure `GLUE_INSTALL_TOKEN` and `GLUE_CUSTOMER_TOKEN`. Keep the repository and its Actions logs private because its readers have access to protected Check material.
2. Run `claude setup-token` locally while signed in to an eligible Claude subscription. Save the resulting token as the repository's `CLAUDE_CODE_OAUTH_TOKEN` Actions secret. Use your own account's token in a repository you control. Anthropic documents this setup for Pro and Max subscriptions. Organization-managed seats may have additional policies. [Anthropic’s GitHub Action setup](https://github.com/anthropics/claude-code-action/blob/4411a9e9b0283becf4b924f7bce360fd7756c78c/docs/setup.md)
3. Set the repository variable `STORE_SKILLS_STOREFRONT_URL` to a public HTTPS storefront or deployed preview. To use this standalone Action, put its full commit SHA in the generated audit step’s `uses` field. Replace `<commit-sha>` below with a Claude-capable revision of this repository. Keep the generated Glue installation and the audit step’s Glue environment. If the workflow invokes a bundled action at a local path instead, follow that Store Skills release’s runner instructions.

   ```yaml
   uses: BrickspaceLab/storeskills-action@<commit-sha>
   with:
     model-provider: claude
     claude-code-oauth-token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
     storefront-url: ${{ vars.STORE_SKILLS_STOREFRONT_URL }}
   ```

4. Commit the workflow and its CLI helper. Run it manually from the default branch or open a same-repository pull request. Use a deployed PR preview as the configured URL to audit that change. The checkout supplies theme source evidence. Set job permissions to `contents: read` and keep checkout credentials out of the workspace.

**Billing.** The connected Store Skills account supplies the audit allowance. With the metered catalog, retrying the same workflow job for the same storefront reuses its audit. The official Claude Code GitHub Action uses the repository owner's Claude plan usage allowance. Available usage depends on the account and plan. An account with additional usage enabled can incur charges beyond its included allowance. GitHub-hosted runner minutes are billed by GitHub under the repository's plan. A missing, expired or rate-limited Claude token stops the Claude audit. The workflow never retries it through a paid API. [Anthropic’s usage and billing guide](https://support.claude.com/en/articles/17154008-monthly-api-credits-for-max-ultra-and-team-plans)

## Audit access

The first-party Anthropic Action receives the Claude token directly in the owner's GitHub job. Glue credentials stay in the trusted install and catalog steps. The Claude session starts in an empty directory outside the checkout. Its only audit tools read listed skill and theme files, observe the configured storefront, and checkpoint and validate the report. The browser and observer run with a separate, credential-free environment. Storefront requests are anonymous and read-only. Checks that need checkout interaction, admin access, analytics, screenshots or unavailable evidence can record an individual limitation.

## Optional Codex runner

To use Codex, select `model-provider: codex` and supply `openai-api-key: ${{ secrets.OPENAI_API_KEY }}`. OpenAI API usage is billed to the key’s project. Existing workflows that supply only `openai-api-key` continue to select Codex. When both credentials are supplied without an explicit selection, Claude takes precedence. `model` selects an optional model within the chosen provider. For an explicitly chosen OpenAI-compatible provider, supply the matching credential, model ID, and trusted `responses-api-endpoint`. A protected Vercel Glue deployment can use `vercel-protection-bypass` for catalog access and needs its protection header during the skill installation.

On Node 24, run `npm ci --ignore-scripts`, `node node_modules/playwright/cli.js install chromium --only-shell`, then `npm test`. The browser regression uses local fixtures.
