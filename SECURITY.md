# Security Policy

## Supported versions

Security fixes are provided for the latest published 0.x release.

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's private vulnerability reporting on the repository's **Security** tab. Do not open a public issue, discussion or pull request containing exploit details.

Include:

- the affected version and entry point (`omniweave`, `omniweave/nest`, `omniweave/testing`);
- a description of the issue and its impact;
- minimal reproduction steps or a proof of concept;
- any suggested mitigation.

You can expect an acknowledgement within a few business days. Please allow time for a fix and coordinated disclosure before publishing details.

## Handling credentials and remote assets

- omniweave never writes API keys to logs or errors. Credentials are resolved per request from your `CredentialProvider` or environment variables.
- Do not pass user-controlled URLs to providers that download remote assets (LLMS.BEST uploads) unless the host is trusted. The adapter restricts downloads to `http`/`https`, enforces a size limit (50 MiB by default), blocks loopback, private, link-local, CGNAT and IPv4-mapped IPv6 hosts unless `allowPrivateRemoteHosts` is enabled, disables automatic redirect following (`redirect: 'manual'`), and re-validates protocol and host on every redirect hop (at most 5 hops).
- Error messages can contain response body previews (up to 80 bytes) and URLs from upstream services. Treat them as sensitive as your upstream traffic when logging or displaying them.
- Keep dependencies at zero runtime dependencies; review any proposed addition carefully.
