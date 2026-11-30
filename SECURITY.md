# Security Policy

## Supported Versions

Security fixes are applied to the latest published `0.2.x` release on npm and the `main` branch.

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, report them privately using [GitHub Security Advisories](https://github.com/meka-im/google-trends-for-agent/security/advisories/new) on `meka-im/google-trends-for-agent`.

Include as much of the following information as possible:
- Affected version and surface (`gtfa` CLI, `gtfa-mcp`, Apify Actor, or dsh plugin)
- Steps to reproduce or proof of concept
- Potential impact (e.g., credential/token exposure, SSRF, command injection, XSS)

We aim to acknowledge reports within 48 hours and coordinate a fix and release promptly.

## Credential Hygiene

Never paste real `APIFY_TOKEN` values, OAuth access tokens, or authenticated proxy URLs (`http://user:pass@host`) into public issues, pull requests, or logs.
