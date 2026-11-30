# Contributing to `google-trends-for-agent`

Thank you for your interest in contributing to `google-trends-for-agent`!

## Development Setup

Requirements:
- Node.js `>= 20`
- npm

```bash
git clone https://github.com/meka-im/google-trends-for-agent.git
cd google-trends-for-agent
npm install
npm run build
```

## Running Checks Locally

Before opening a pull request, run the full local verification suite:

```bash
npm run typecheck
npm run build
npm test
npm run check:docs
```

> Note: `npm test` runs offline against fake transports and does not require Google Trends network access or an Apify token. If your shell exports `HTTPS_PROXY` / `HTTP_PROXY`, unset them while running unit tests (`env -u HTTPS_PROXY -u HTTP_PROXY npm test`).

## Pull Request Guidelines

- Keep pull requests focused on a single bug fix, feature, or documentation improvement.
- Add or update unit tests under `test/` for behavioral changes.
- Keep user-facing docs (`README.md`, `README.zh-CN.md`, `docs/`) aligned when changing CLI flags, MCP tools, or dsh plugin behavior.
- Never commit API tokens, Apify credentials, proxy credentials, or local `.gtfa/` snapshot caches.
- Preserve the published CLI/MCP JSON envelope shape (`schemaVersion: 1`); breaking contract changes require an explicit discussion first.

## Reporting Bugs & Requesting Features

- **Bugs**: Use the [Bug Report](https://github.com/meka-im/google-trends-for-agent/issues/new?template=bug_report.yml) form and include the surface (`gtfa` CLI, `gtfa-mcp`, Apify Actor, or dsh plugin), command/filter, and exact error code.
- **Feature requests**: Use the [Feature Request](https://github.com/meka-im/google-trends-for-agent/issues/new?template=feature_request.yml) form.
- **Security issues**: See [SECURITY.md](SECURITY.md) — please do not disclose vulnerabilities in public issues.

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).
