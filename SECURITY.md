# Security

Security fixes target the latest Backprop release.

Report vulnerabilities privately through [GitHub vulnerability
reporting](https://github.com/tginart/backprop/security/advisories/new). If that route
is unavailable, contact a maintainer through their public GitHub profile and request a
private channel before sending details. Do not put credentials, private experiment data
or exploit details in a public issue.

Backprop does not scrub secrets deliberately logged by users. Foundry dataset
permissions determine access; logical project names do not isolate users. Logged HTML is
sandboxed with scripts disabled. Custom charts reject external resources and use an
expression interpreter.

Registered dashboard templates run JavaScript automatically when a viewer opens
the Dashboards tab. Grant write access only to people you trust to publish code.
The app passes the selected run's JSON to an isolated frame with scripts enabled.
The frame has an opaque origin and a restrictive resource policy. Do not put
secrets in dashboard data.

Keep browser assets, deployment CSP and notices together. See [dependency
security](docs/dependency-security.md) for renderer protections and known dependency
risks.
