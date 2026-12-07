# Architecture: <name>

<!-- Budget: 200 prose lines, 16 rows per table. Keep the 10 headings, in this order. The numbers are the same as in design.md. -->
<!-- A section that does not apply holds one line: n/a: <reason> -->
<!-- The design of each feature may write "inherits: architecture" in DS-05 to DS-11, then only its differences. -->

## DS-01 Context and components

<the components of the product, what each one owns, how they talk to each other>

<!-- Existing repo: one row per concern, from the scout reports. The example must exist at HEAD. -->
| Concern | Standard | Example file:line |
|---|---|---|
| <concern> | <the standard of this repo> | <src/File.cs:12> |

## DS-02 Costly decisions

<!-- One row per choice that is costly to undo. The user answers each one. Never pick one yourself. -->
<!-- Options: 2 or 3, split by ";". Or: no real alternative: follows <ID or file:line> -->
| D | Decision | Options | Choice | Why | Undo cost |
|---|---|---|---|---|---|
| D-nnn | <topic> | <option a>; <option b> | <the answer of the user> | <reason> | <cost> |

## DS-05 Local stack

<!-- Fill from templates/parts/local-stack.md. Write image tags and file names in backticks. -->
| Component | Local form | Image tag | Health check |
|---|---|---|---|
| <component> | <container, process, fake> | <pinned tag> | <command or URL> |

Runner: <./dev>
Cannot run locally: <name (reason) or none>

## DS-06 Observability

<!-- Fill from templates/parts/observability.md. At most 40 lines. -->
Mode: <full, touched parts only, n/a>

| S-nnn | Kind | Name | Attributes | Alert | e2e |
|---|---|---|---|---|---|
| S-001 | <span, counter, log> | <name> | <attributes> | <rule or none> | <yes or no> |

## DS-07 Quality profile

<!-- Fill from templates/parts/design-quality.md. Write config file names in backticks. -->
| Check | Tool | Source | Mode | Threshold |
|---|---|---|---|---|
| <check> | <tool> | <config file> | <fail, warn> | <value> |

## DS-08 Dependency rules

| Rule | Enforced by |
|---|---|
| <who may depend on whom> | <test or tool> |

## DS-10 Security

<!-- Fill from templates/parts/design-security.md: trust boundaries, authorization matrix, secrets, personal data, supply chain, critical operations, server-set fields. -->

## DS-11 Tools and downloads

<!-- Every tool, image, browser and package the design needs. Pin every version, never "latest". Forge installs nothing. -->
<!-- Kind: command, image, package or browser. Here: yes or no, as "forgectl baseline env" prints it. Needed: must or optional. -->
| Name | Kind | Version | Size | Sends out | Licence | Here | Install | Needed | For |
|---|---|---|---|---|---|---|---|---|---|
| <name or image:tag> | command | <pinned> | <size> | <what leaves the machine> | <licence> | <yes or no> | <command> | must | <what needs it> |

## DS-13 Risks

| Risk | Likelihood | Impact | Answer |
|---|---|---|---|
| <risk> | <low, medium, high> | <low, medium, high> | <what we do> |

## DS-14 Forge decided

<!-- Details that are cheap to undo. Each one is a D-nnn with "picked: default". The user may veto by writing. -->
| D | Detail | Chosen | Undo cost |
|---|---|---|---|
| D-nnn | <detail> | <choice> | <cost> |
