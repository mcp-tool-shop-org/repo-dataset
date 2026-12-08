# Security Policy

## Supported Versions

| Version | Supported |
|---------|-----------|
| 1.2.x   | Yes       |
| < 1.2   | No        |

## Reporting a Vulnerability

Please report security vulnerabilities privately via [GitHub Security Advisories](https://github.com/mcp-tool-shop-org/repo-dataset/security/advisories/new) or by email at **64996768+mcp-tool-shop@users.noreply.github.com** with:

- Description of the vulnerability
- Steps to reproduce
- Affected version(s)
- Potential impact

### Response and Disclosure Timeline

| Action | Target |
|--------|--------|
| Acknowledge & initial triage | 48 hours |
| Assess severity | 7 days |
| Release fix | 30 days |
| Coordinated public disclosure SLA | 90 days |

## Scope

Security issues for this tool include but are not limited to:

- **Path traversal** -- scanning or resolving files outside the target repository
- **Data exfiltration** -- leaking repository contents to unintended destinations
- **Output injection** -- crafted repo content that poisons generated datasets
- **Dependency vulnerabilities** -- known CVEs in runtime dependencies

Issues that are **not** in scope: bugs in generated dataset formatting, feature requests, or performance problems.

## Disclosure

We follow coordinated disclosure. Please do not open public issues for security vulnerabilities.
