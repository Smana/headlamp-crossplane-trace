# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Report it privately, through GitHub Security Advisories:

1. Go to the **Security** tab of this repository.
2. Select **Report a vulnerability**.
3. Describe the problem, the version it affects and, if you can, how to reproduce it.

You can find the same form at
<https://github.com/Smana/headlamp-crossplane-trace/security/advisories/new>. If private reporting
is unavailable to you, open an issue that only says that you have found a security problem, and
nothing about the details, so that a maintainer can give you a private channel.

## What to expect

- A maintainer confirms that the report was received, and agrees with you on a private channel for
  the follow-up.
- When the report is accepted, a fix is published, with a GitHub Security Advisory if the problem
  could affect other users, and with the reporter credited unless they prefer otherwise.

## Scope

This repository is a Headlamp plugin. It reads objects from a cluster through Headlamp's API proxy,
as the user Headlamp acts for, and writes nothing. Reports that matter here include: a way to make
the plugin send a request it should not send, to show one user another user's data, or to run code
in Headlamp through a malicious object name or message.

## Supported versions

Only the latest `main` receives security fixes. There are no maintenance releases for older
versions.
