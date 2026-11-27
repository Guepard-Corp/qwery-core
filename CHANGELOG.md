# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Initial open source release preparation
- Code of Conduct
- Contributing guidelines
- Security policy
- Pull request templates
- Issue templates (Bug Report, Enhancement)
- ✨ GFS database branching (a safety layer letting the agent snapshot/branch a datasource before destructive operations): `Branching` domain port, destructive-SQL classifier, `guardedWrite` use case, and a `branching-gfs` adapter wrapping the `gfs` CLI. The TUI header shows the detected GFS version; the install script also installs GFS.
- ✨ TUI end-to-end test suite (`apps/e2e`): renders the real Ink app via `ink-testing-library` against mocked services, with in-memory and real `sqlite`/DuckDB tiers. Produces HTML "screenshots" + a gallery and a screenshot-on-failure. Covers slash commands (`/context`, `/models`, `/datasources`, `/agents`, `/resume`, `/layout`, `/clear`, `/update`, …) and non-slash flows (chat persistence, `runQuery` tool call on real DuckDB, `!cmd` shell, Ctrl+C abort, input history/autocomplete).
- ✨ LLM eval harness (`evals/`): runs critical scenarios against a real model (Ollama by default, any OpenAI-compatible endpoint via env) with machine-checked pass-rates over multiple runs. Seeded with an NL→SQL golden-answer eval.
- Tiered test-coverage gate (`tooling/coverage-gate.ts`) enforcing ADR #16 thresholds, with lcov capture and an HTML report (`bun run coverage:html`).

### Changed
- Updated README with comprehensive documentation
- 🚨 Rebuild Qwery from a React Router 7 web app + Tauri/Electron desktop into an agentic terminal UI (TUI) on Bun, Ink, DuckDB, and a hexagonal architecture.
- Migrate the CI/CD pipeline from pnpm/Node/Tauri to Bun (CI, CodeQL, release tarballs, Dependabot).
- Retarget the issue templates and CLI header to the data-agent / coding-agent taxonomy.

### Deprecated

### Removed
- 🚨 React Router web application and Tauri/Electron desktop packaging (replaced by the TUI).

### Fixed

### Security

## [0.2.9] - 2026-11-27

### Added
- `TurnContext.messageId`: the host's id for the answer it will persist. `runTurn` streams it in the `start` chunk, so the streamed answer and the stored message share one id; without it the runtime generates an id per turn. A step-limit finalization still streams a single `start` chunk.

## [0.2.8] - 2026-11-27

### Security
- Aggregate arguments may only be plain columns, literals or casts of them, at both levels: `CASE`, `IF`/`IIF`, `COALESCE`, `NULLIF`, comparisons, arithmetic and functions over columns, `FILTER` and `WITHIN GROUP` are refused (`aggregate-argument`), so an aggregate can no longer single out one row such as `MAX(CASE WHEN id = 42 THEN salary ELSE 0 END)`.
- Row-collecting and row-picking aggregates (`string_agg`, `list`, `array_agg`, `any_value`, `max_by`, `count_if`, `bool_or`, ...) are refused anywhere in the statement (`row-collecting-aggregate`), including behind another aggregate.
- Only `COUNT` may appear in `HAVING`, `QUALIFY` and `ORDER BY` (`clause-aggregate`).

## [0.2.7] - 2026-11-27

### Added
- Minimum group size at the grouped level: a grouped `runQuery` projects `COUNT(*) AS <name>`, and an answer holding a group under `minGroupSize` rows (default 5, 2–100) is refused (`small-group`). `minGroupSize` is read from the CLI config, globally and per datasource.
- `validateExternalAccess` and the `external-access` refusal.
- `ModelSafeError` and stable engine error codes (`timeout`, `cancelled`, `permission-denied`, `type-error`, `syntax-error`, `unknown-reference`, `engine-error`).
- Headless mode: `qwery -p "<prompt>" [--datasource|-d <name|id>]... [--json]` runs one turn with the TUI's tools, validator and configured model visibility, prints the answer (or `{ answer, tools }` with `--json`), and exits `0` on an answer, `1` on a usage or configuration error, `2` when a datasource or the agent fails.
- `QWERY_HOME` relocates the CLI's user state (config, local database, keys, user skills and agents); the installation and self-updater stay in `~/.qwery`.

### Changed
- The CLI `runQuery` enforces the configured visibility exactly like the server profile: shape from `modelVisibility`, `maxGroups`, `minGroupSize` and `columnTags` plus the detector over the attached catalog, then query and answer validation.
- `validateAgentAnswer(answer, shape, sql)` takes the statement to find the group count.
- Release artifacts are built with Bun 1.4.4: the TUI compiled with Bun 1.3.8 could abort with a malloc double free on macOS. CI checks still run on Bun 1.3.8.

### Security
- Agent queries may not read files or the network (`read_*`, `glob`, `http*`, `*_scan`, `sniff_csv`, `query`, `getenv`, a file literal in `FROM`, ...) at any level, in `runQuery`, `describeQuery` and `present`.
- Engine errors reach the model as `[code] sentence` only; engine messages that quote values (for example in double quotes) no longer reach it. The detail stays in the local UI and logs.
- The server profile now sends the sensitive columns at level A too.

## [0.2.6] - 2026-11-27

### Changed
- The aggregate result shape carries the sensitive columns (`sensitiveColumns`, optional), so level A guards them too.

### Security
- At both levels a sensitive column may only be the direct argument of `COUNT`, anywhere in the statement; whole-row references (`to_json(c)`, `GROUP BY c`) are refused; with sensitive columns, `FROM` reads plain tables only (no `WITH`, subquery, table function or column alias list). Closes renaming bypasses such as `WITH x AS (SELECT email e FROM t) SELECT MAX(e) FROM x` and value inference such as `WHERE email LIKE 'a%'`.

## [0.2.5] - 2026-11-27

### Fixed
- Refusals name the offending column in backticks, so it survives the redaction of quoted literals; column refusals also carry a structured `column` field.

## [0.2.4] - 2026-11-27

### Added
- Model visibility levels: strict (one row of aggregates) and grouped (`GROUP BY` on non-sensitive columns, at most `maxGroups` rows), with the strictest of organization, project and datasource winning; CLI config keys `modelVisibility`, `maxGroups` and `datasourceVisibility` (overrides may only narrow, `columnTags` mark columns).
- A built-in detector of personal-data columns by name and type.
- `createAgentRuntime` with a `cli` and a `server` tool profile, the `AgentCompute` port and `createDuckDBAgentCompute`.
- `@qwery/conformance`: a recording fake model, `assertNoRowLevelData` and `runAgentComputeConformance` for any `AgentCompute` adapter.
- The libraries are built to `dist` and published to npm under `@qwery`; the CLI ships as an npm package and a Homebrew formula, and package-managed installs are updated by their package manager.

### Security
- The server profile merges the detector over the attached catalog with the provided classifications, so an empty classification list no longer lets `GROUP BY email` through, and falls back to the strict level when the catalog is unavailable.
- The query validator refuses comments, dollar-quoted and escape strings, unbalanced parentheses, extra statements and window functions.

## [0.1.0] - 2025-11-11

### Added
- Initial release of Qwery Core
- React Router 7 web application
- Electron desktop application
- Natural language to SQL query generation
- Multi-database support (PostgreSQL, MySQL, MongoDB, DuckDB, ClickHouse, SQL Server)
- AI-powered agents for data workflows
- Template system for notebooks, queries, and dashboards
- Turborepo monorepo structure
- Core domain packages
- Repository implementations (IndexedDB, Memory)
- Extension SDK for custom datasources
- Datasources feature package
- Notebook feature package
- Playground feature package
- UI component library with Shadcn UI
- Tailwind CSS 4 styling
- TypeScript support across all packages
- Comprehensive test coverage with Vitest
- Storybook for component development

### Known Issues
- Project is under active development and not production-ready
- Breaking changes expected in upcoming releases
- Some features are incomplete

---

## Changelog Guidelines

When adding entries to the changelog:

### Categories
- **Added**: New features
- **Changed**: Changes to existing functionality
- **Deprecated**: Soon-to-be removed features
- **Removed**: Removed features
- **Fixed**: Bug fixes
- **Security**: Vulnerability fixes

### Format
- Use present tense ("Add feature" not "Added feature")
- Reference PRs and issues when applicable: `(#123)`
- Use emoji prefixes matching PR conventions:
  - 🎉 New Datasource
  - ✨ New Feature
  - 🐛 Bug Fix
  - 📝 Documentation
  - 🚨 Breaking Change

### Example Entry
```markdown
## [1.0.0] - 2025-12-01

### Added
- ✨ New datasource: Snowflake connector (#456)
- Support for custom SQL templates (#457)

### Fixed
- 🐛 PostgreSQL: Connection timeout issues (#458)
```

[Unreleased]: https://github.com/Guepard-Corp/qwery-core/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/Guepard-Corp/qwery-core/releases/tag/v0.1.0

