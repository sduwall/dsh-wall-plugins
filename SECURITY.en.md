# Security Policy

## Supported Versions

Each plugin is released independently; security fixes are provided only for the latest release of each plugin (the latest minor line). Please upgrade before confirming an issue on older versions.

## Reporting a Vulnerability

- Do not open a public issue with vulnerability details. Report privately via a GitHub private security advisory
  <https://github.com/sduwall/dsh-wall-plugins/security/advisories/new>, or contact the maintainer (`@sduwall`)
  through the Gitee repository page. You may also first open an issue **without details** saying "a security issue needs private communication", and the maintainer will reach out.
- Include: affected plugin and version, host version, reproduction steps, impact (whether credentials are leaked or it can be triggered remotely), and an optional suggested fix.

## Logs and Credentials

The plugins in this repository read and write reporting endpoints, OIDC access/refresh tokens, SMTP and group-bot credentials:

- Redact tokens, passwords, webhook URLs, MAC addresses, internal IPs and real recipients before filing an issue.
- Do not commit `settings.yaml`, `.env`, or actual configuration under profile directories. The root `.gitignore` ignores the `.env` family.
- Plugin bridge routes accept loopback origins only by default and mask credentials. If you find a way to bypass this, report it through the channels above.

## Handling

The maintainer first confirms the impact, then provides a fixed version and upgrade advice in private communication. After a fix is released, credit may be given in the issue/release (with the reporter's consent).
