# Repository Guidelines

This guide applies to a newly started workspace. As the project takes shape, update this file with the directories, commands, and conventions contributors can verify in the repository.

## Project Structure

Keep the initial layout simple. For example, put application or library code in `src/` and tests in `tests/` if those paths fit the chosen framework. Keep assets near the feature that uses them, or use the framework's standard asset directory. Document the main entry point once it exists so contributors know where to start.

## Build and Local Development

When adding the first runnable code, document the required runtime, dependency installation, and the exact commands to build, run, and check the project from the root. Include any required environment variable names with example values. After Git is initialized, use `git status --short` to review changed files and `git diff --check` to check unstaged changes for whitespace errors.

## Coding Style and Testing

Follow the chosen language's standard formatting and the naming conventions in neighboring files. When a formatter or linter is introduced, commit its configuration and document the command contributors should run.

Use the test runner's discovery and naming conventions. Name each test for the behavior it checks, and add a regression case when fixing a bug that existing tests missed. Document the full test command, how to run a single test, and any coverage threshold once one is configured.

## Commits and Pull Requests

Use a short, descriptive commit subject such as `Add initial project setup`. Keep each pull request focused. Describe the change, why it matters, and how you verified it. Link the relevant issue when available and include screenshots for visible interface changes when they help reviewers.
