# Accessibility Statement

We aim to make `google-trends-for-agent` (`gtfa`), its MCP server (`gtfa-mcp`), and its DeepSeek Harness (`dsh`) Dashboard UI usable by as many people as possible.

## Supported Surfaces

- **CLI (`gtfa`) & MCP (`gtfa-mcp`)**: Emit deterministic, screen-reader-friendly plain text and structured JSON (`--json`, `--pretty`) without relying on color alone to convey status or errors.
- **DeepSeek Harness (`dsh`) Dashboard UI**: Uses semantic HTML controls, keyboard-accessible buttons/pickers, explicit text labels alongside status badges, and high-contrast light/dark themes.

## Known Limitations

- Interactive SVG trend charts (`TrendChart`) provide summary metrics in the accompanying data table and CSV export, though point-by-point SVG hover tooltips are primarily pointer-driven.

## Reporting Accessibility Barriers

If you encounter an accessibility barrier in the CLI, documentation, or Dashboard UI, please open an issue using our [Bug Report template](https://github.com/meka-im/google-trends-for-agent/issues/new?template=bug_report.yml) or start a thread in [GitHub Discussions](https://github.com/meka-im/google-trends-for-agent/discussions).
