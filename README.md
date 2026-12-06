# College App

An Arabic-first college management system and learning management system built by a student in Sudan for Al-Nasr Technical College. The project is intended to bring academic materials and campus workflows into one place; it is currently a pilot and has not been adopted or approved by the college.

## What it includes

- Separate experiences for administrators, lecturers, students, and batch leaders.
- Courses, lectures, learning materials, assignments, submissions, attendance, quizzes, fees, and notifications.
- A study assistant for questions, course files, and summaries.
- A progressive web app and Android/iOS clients built with Capacitor.

## Technology

- Node.js and Express
- MongoDB with Mongoose
- HTML, CSS, and JavaScript (PWA)
- Capacitor for Android and iOS
- Socket.IO and Firebase services for real-time and push notifications

The repository's `package.json` and configuration files are the source of truth for current dependencies and setup.

## Run locally

Requirements: a supported Node.js version, npm, and a MongoDB instance you can access.

1. Clone this repository and install dependencies:

   ```sh
   npm install
   ```

2. Copy the example environment file and set the values for your own development environment. Do not commit real credentials or student data.

   ```sh
   cp .env.example .env
   ```

3. Start the server:

   ```sh
   npm start
   ```

   For development, use `npm run dev`. The available test and check scripts are listed in `package.json`.

## Roadmap

### NFC smart-card attendance and campus entry

This is a design-stage roadmap item, not an implemented feature in this repository. The proposal explores NFC-card attendance, with a QR alternative and possible campus-entry checks. It needs implementation, testing, and approval before it can be described as available or used by the college.

## Project status

This is an early, independently built pilot for one college. The college has not approved it for official use, and registrations do not mean institutional adoption. Feedback and code contributions are welcome, especially fixes, tests, accessibility improvements, and documentation.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, checks, and how to propose a change.

## License

MIT. See [LICENSE](LICENSE).
