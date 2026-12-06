# Contributing

Thanks for considering a contribution to College App. The project is an early pilot, so please check the current scope before starting a large change.

## Before you start

- Open an issue or discussion for substantial changes so the approach can be agreed on first.
- Keep pull requests focused and explain the user-facing problem they address.
- Do not include real student information, passwords, API keys, service-account files, or production data in code, screenshots, logs, or test fixtures.
- The NFC smart-card attendance and campus-entry idea is a roadmap/design item, not an implemented feature. Do not describe it as available or tested in the repository.

## Development setup

1. Install a supported Node.js version, npm, and a development MongoDB instance.
2. Install dependencies with `npm install`.
3. Copy `.env.example` to `.env` and provide local development values. Keep secrets out of Git.
4. Start the app with `npm start`, or use `npm run dev` while developing.

## Checks

Review the scripts in `package.json` and run the relevant checks before opening a pull request. The current general check is `npm test`. If a check needs credentials or services, use local test credentials and state that requirement in the pull request. Do not claim a check passed unless you ran it.

## Pull requests

Include:

- A short problem statement and summary of the change.
- How the change was tested, including any checks not run.
- Screenshots for visual changes, using test data only.
- Notes about configuration or migration changes, if applicable.

By submitting a contribution, you agree that it may be distributed under the project's MIT License.
